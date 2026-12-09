/**
 * Upload a pack to Vercel Blob, laid out the way the app downloads it:
 *   <base url>/<pack id>/<version>/<file>          (src/recitation/asr/modelStore.ts, src/lib/mushaf/pack.ts)
 *
 *   npm run upload-models -- <folder with the pack's files> [pack id]
 *
 * Packs: the voice models (src/recitation/asr/modelPack.ts), and the mushaf fonts `qcf-v2`, whose file list is
 * public/data/mushaf-fonts.json (built with the fonts by scripts/build-mushaf-data.py; its manifest.json is
 * uploaded too, for other clients); and hosted reciters' ayah clips, `recitation-<id>` (src/lib/memorize.ts), whose
 * file list is the manifest.json that scripts/split-ayahs.ts --clips writes beside them (not uploaded: each
 * surah's folder has its own).
 *
 * The token comes from BLOB_READ_WRITE_TOKEN, or from `.env.local` (gitignored) in this folder: paste the line
 * from Vercel → Storage → your Blob store → .env.local, or run `vercel env pull .env.local`.
 *
 * Or to Cloudflare R2 (the reciters' clips: thousands of files, more than Blob's free plan allows), with --r2:
 *   npm run upload-models -- <dir> recitation-<id> --r2
 * over R2's S3 API, from R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_PUBLIC_URL (the bucket's
 * public URL, e.g. https://pub-….r2.dev) and R2_BUCKET (default itqan-bucket). The bucket's
 * CORS policy must allow GET from any origin, with the Range header. Then print VITE_AUDIO_BASE_URL.
 *
 * Every file is checked against the pack's size and SHA-256 before upload, so a wrong model (e.g. v3.1 instead
 * of v3) never reaches users. Files already uploaded with the right size are skipped. Afterwards the script
 * fetches each public URL back and checks CORS and Range, which the app needs, then prints the value for
 * VITE_MODEL_BASE_URL. Model weights never go into git (spec rule 5); this is how they reach users instead.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { head, put } from "@vercel/blob";
import { DEFAULT_PACK, MODEL_PACKS } from "../src/recitation/asr/modelPack";
import { MUSHAF_PACK, type MushafManifest } from "../src/lib/mushaf/pack";

interface Pack {
  id: string;
  version: string;
  files: { name: string; bytes: number; sha256: string }[];
}

/** The mushaf font pack as the app expects it, plus its manifest file. */
function mushafPack(): Pack {
  const file = "public/data/mushaf-fonts.json";
  const text = fs.readFileSync(file);
  const manifest = JSON.parse(text.toString()) as MushafManifest;
  const sha256 = createHash("sha256").update(text).digest("hex");
  return { ...manifest, files: [...manifest.files, { name: "manifest.json", bytes: text.length, sha256 }] };
}

const argv = process.argv.slice(2);
const toR2 = argv.includes("--r2");
const [dir, packId = DEFAULT_PACK.id] = argv.filter((a) => a !== "--r2");
/** A hosted reciter's clips, as listed by split-ayahs' manifest.json in `dir`. */
function recitationPack(): Pack {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as Omit<Pack, "id">;
  return { id: packId, ...manifest };
}

const pack: Pack | undefined =
  packId === MUSHAF_PACK.id ? mushafPack() : packId?.startsWith("recitation-") && dir ? recitationPack() : MODEL_PACKS.find((p) => p.id === packId);
if (!dir || !pack) {
  console.error(`usage: npx tsx scripts/upload-models.ts <dir> [${[...MODEL_PACKS.map((p) => p.id), MUSHAF_PACK.id, "recitation-<id>"].join(" | ")}]`);
  process.exit(1);
}
if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local"); // never overrides what is already set
if (toR2) {
  const missing = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_PUBLIC_URL"].filter((v) => !process.env[v]);
  if (missing.length) {
    console.error(`--r2 needs ${missing.join(", ")} (in the environment or quran-v2/.env.local).`);
    process.exit(1);
  }
} else if (!process.env.BLOB_READ_WRITE_TOKEN) {
  console.error(
    "No BLOB_READ_WRITE_TOKEN. Put this line in quran-v2/.env.local (it is gitignored):\n" +
      '  BLOB_READ_WRITE_TOKEN="vercel_blob_rw_…"\n' +
      "Copy it from Vercel → Storage → your Blob store → .env.local tab.",
  );
  process.exit(1);
}

const CACHE_SECONDS = 365 * 24 * 3600; // a pack version never changes; a new model gets a new version path

/** Where a pack goes: whether a file is there already (its public URL), and putting one there. */
interface Store {
  existing(pathname: string, bytes: number): Promise<string | null>;
  put(pathname: string, local: string, bytes: number, contentType: string): Promise<string>;
}

const blobStore: Store = {
  async existing(pathname, bytes) {
    const e = await head(pathname).catch(() => null);
    return e && e.size === bytes ? e.url : null;
  },
  async put(pathname, local, bytes, contentType) {
    // small files go up as a Buffer: a stream can't be re-read when the Blob client retries a request
    // ("Response body object should not be disturbed or locked")
    const body = bytes > 8 << 20 ? fs.createReadStream(local) : fs.readFileSync(local);
    const res = await put(pathname, body, {
      access: "public",
      addRandomSuffix: false,
      allowOverwrite: true,
      multipart: bytes > 8 << 20,
      contentType,
      cacheControlMaxAge: CACHE_SECONDS,
    });
    return res.url;
  },
};

async function r2Store(): Promise<Store> {
  const env = process.env as Record<string, string>;
  const s3 = new S3Client({
    region: "auto",
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  const bucket = env.R2_BUCKET || "itqan-bucket"; // the token may not list buckets, so no lookup
  console.log(`R2 bucket ${bucket}`);
  const publicBase = env.R2_PUBLIC_URL.replace(/\/$/, "");
  return {
    async existing(pathname, bytes) {
      const e = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: pathname })).catch(() => null);
      return e && e.ContentLength === bytes ? `${publicBase}/${pathname}` : null;
    },
    async put(pathname, local, _bytes, contentType) {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: pathname,
          Body: fs.readFileSync(local), // clips and fonts are small; a Buffer survives the client's retries
          ContentType: contentType,
          CacheControl: `public, max-age=${CACHE_SECONDS}, immutable`,
        }),
      );
      return `${publicBase}/${pathname}`;
    },
  };
}

const store = toR2 ? await r2Store() : blobStore;

async function sha256(file: string) {
  const h = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest("hex");
}

const CONTENT_TYPES: Record<string, string> = { ".woff2": "font/woff2", ".json": "application/json", ".mp3": "audio/mpeg" };

let base = "";
const upload = async (f: Pack["files"][number]) => {
  const local = path.join(dir, f.name);
  const pathname = `${pack.id}/${pack.version}/${f.name}`;
  if (!fs.existsSync(local)) throw new Error(`missing ${local}`);
  const size = fs.statSync(local).size;
  const hash = await sha256(local);
  if (size !== f.bytes || hash !== f.sha256) {
    throw new Error(`${local} is not the file this pack expects (size ${size} vs ${f.bytes}, sha256 ${hash.slice(0, 12)}… vs ${f.sha256.slice(0, 12)}…)`);
  }
  let url = await store.existing(pathname, f.bytes);
  if (url) {
    console.log(`= ${pathname} already uploaded`);
  } else {
    url = await store.put(pathname, local, f.bytes, CONTENT_TYPES[path.extname(f.name)] ?? "application/octet-stream");
    console.log(`↑ ${pathname} (${(f.bytes / 1e6).toFixed(1)} MB)`);
  }
  base = url.slice(0, url.length - pathname.length - 1);

  // The app fetches cross-origin from a COEP page and resumes with Range: check both.
  const r = await fetch(url, { headers: { Range: "bytes=1-4", Origin: "https://example.com" } });
  const cors = r.headers.get("access-control-allow-origin");
  const ok = r.status === 206 && (cors === "*" || cors === "https://example.com");
  console.log(`  ${ok ? "✔" : "✘"} Range → ${r.status}, CORS → ${cors ?? "none"}`);
  if (!ok) process.exitCode = 1;
};

const queue = [...pack.files];
await Promise.all(
  Array.from({ length: 6 }, async () => {
    for (let f = queue.shift(); f; f = queue.shift()) await upload(f);
  }),
);
console.log(`\n${toR2 ? "VITE_AUDIO_BASE_URL" : "VITE_MODEL_BASE_URL"}=${base}`);
