/**
 * Cut a hosted reciter's ayah clips from cut times worked out earlier by scripts/split-ayahs.ts, without the
 * speech model: download each whole-surah recording, cut it with ffmpeg, write the manifest.
 *
 *   npm run cut-hosted -- <reciter id> [out dir] [--surahs 4,5]
 *   npm run upload-models -- <out dir> recitation-<reciter id> --r2
 *
 * The cut times are scripts/hosted/<reciter id>.json: { source, recitations: { surah: midad recitation id },
 * timings: { surah: [[ayah, start, end], …] } } (ayah 0 = the basmala). The recordings come from midad.com:
 * each recitation page carries a signed download link. Downloads go to <out dir>/source and are kept, so a
 * rerun only cuts what is missing. The clips (SSSAAA.mp3, everyayah's naming) and one manifest.json for all
 * of them go to <out dir> (default ~/Downloads/recitation-<reciter id>).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

interface Hosted {
  source: string;
  recitations: Record<string, number>;
  timings: Record<string, [number, number, number][]>;
}

const root = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const si = args.indexOf("--surahs");
const only = si >= 0 ? new Set(args.splice(si, 2)[1].split(",").map(Number)) : null;
const [id, outArg] = args;
if (!id) {
  console.error("usage: npm run cut-hosted -- <reciter id> [out dir] [--surahs 4,5]");
  process.exit(1);
}
const data: Hosted = JSON.parse(fs.readFileSync(path.join(root, "scripts/hosted", `${id}.json`), "utf8"));
const out = path.resolve(outArg ?? path.join(os.homedir(), "Downloads", `recitation-${id}`));
const srcDir = path.join(out, "source");
fs.mkdirSync(srcDir, { recursive: true });
const pad3 = (n: number) => String(n).padStart(3, "0");

async function download(surah: number): Promise<string> {
  const file = path.join(srcDir, `${pad3(surah)}.mp3`);
  if (fs.existsSync(file)) return file;
  const page = await (await fetch(`https://midad.com/recitation/${data.recitations[surah]}`)).text();
  const url = page.match(/https:\/\/[^"]+\.mp3\?[^"]+/g)?.find((u) => !u.includes("&amp;"));
  if (!url) throw new Error(`no download link on midad.com/recitation/${data.recitations[surah]}`);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`surah ${surah}: ${res.status} from ${new URL(url).host}`);
  await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(`${file}.part`));
  fs.renameSync(`${file}.part`, file);
  return file;
}

const surahs = Object.keys(data.timings).map(Number).filter((s) => !only || only.has(s)).sort((a, b) => a - b);
const t0 = Date.now();
for (const surah of surahs) {
  const input = await download(surah);
  const cuts = data.timings[surah];
  for (const [a, start, end] of cuts) {
    const file = path.join(out, `${pad3(surah)}${pad3(a)}.mp3`);
    if (fs.existsSync(file)) continue;
    // the same cut as split-ayahs --clips
    const r = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-ss", String(start), "-t", (end - start).toFixed(2), "-i", input, "-vn", "-b:a", "128k", `${file}.part.mp3`]);
    if (r.status !== 0) throw new Error(`ffmpeg failed on ${surah}:${a}: ${r.stderr}`);
    fs.renameSync(`${file}.part.mp3`, file);
  }
  console.log(`surah ${surah}: ${cuts.length} clips (${((Date.now() - t0) / 60000).toFixed(1)} min)`);
}

// one manifest for every clip in the folder, so upload-models sends them all
const files = fs
  .readdirSync(out)
  .filter((f) => /^\d{6}\.mp3$/.test(f))
  .sort()
  .map((name) => {
    const bytes = fs.readFileSync(path.join(out, name));
    return { name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify({ version: "1", files }, null, 1));
console.log(`${files.length} clips in ${out}\nnext: npm run upload-models -- ${out} recitation-${id}`);
