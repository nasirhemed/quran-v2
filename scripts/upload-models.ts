/**
 * Upload a pack to our Cloudflare R2 bucket, laid out the way the app downloads it:
 *   <base url>/<pack id>/<version>/<file>          (src/recitation/asr/modelStore.ts, src/lib/mushaf/pack.ts,
 *                                                    src/lib/memorize.ts)
 *
 *   npm run upload-models -- <folder with the pack's files> [pack id]
 *
 * Packs: the voice models (src/recitation/asr/modelPack.ts), and the mushaf fonts `qcf-v2`, whose file list is
 * public/data/mushaf-fonts.json (built with the fonts by scripts/build-mushaf-data.py; its manifest.json is
 * uploaded too, for other clients); and hosted reciters' ayah clips, `recitation-<id>` (src/lib/memorize.ts), whose
 * file list is the manifest.json that scripts/split-ayahs.ts --clips writes beside them (not uploaded: each
 * surah's folder has its own).
 *
 * Over R2's S3 API, from R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_PUBLIC_URL (the bucket's public
 * URL, e.g. https://pub-….r2.dev) and R2_BUCKET (default itqan-bucket), from the environment or `.env.local`
 * (gitignored) in this folder. The bucket's CORS policy must allow GET/HEAD from any origin, with the Range header.
 * (Everything used to be on Vercel Blob; its free plan is too small for thousands of clips, so it all moved to R2.)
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

const [dir, packId = DEFAULT_PACK.id] = process.argv.slice(2);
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
const missing = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_PUBLIC_URL"].filter((v) => !process.env[v]);
if (missing.length) {
  console.error(`upload-models needs ${missing.join(", ")} (in the environment or quran-v2/.env.local).`);
  process.exit(1);
}

const CACHE_SECONDS = 365 * 24 * 3600; // a pack version never changes; a new model gets a new version path

/** Where a pack goes: whether a file is there already (its public URL), and putting one there. */
interface Store {
  existing(pathname: string, bytes: number): Promise<string | null>;
  put(pathname: string, local: string, bytes: number, contentType: string): Promise<string>;
}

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
          Body: fs.readFileSync(local), // a Buffer survives the client's retries (a stream can't be re-read); models are ~130 MB at most
          ContentType: contentType,
          CacheControl: `public, max-age=${CACHE_SECONDS}, immutable`,
        }),
      );
      return `${publicBase}/${pathname}`;
    },
  };
}

const store = await r2Store();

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
console.log(`\nVITE_MODEL_BASE_URL=${base}`);
