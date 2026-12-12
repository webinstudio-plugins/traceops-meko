import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const src = new URL('../src/', import.meta.url);
const lib = new URL('../docs/lib/', import.meta.url);
const write = process.argv.includes('--write');
if (write) await mkdir(lib, { recursive: true });
const files = (await readdir(src)).sort();
if (write) {
  for (const file of files) await copyFile(new URL(file, src), new URL(file, lib));
}
const actual = (await readdir(lib)).sort();
if (JSON.stringify(files) !== JSON.stringify(actual)) throw Error('src/ and docs/lib/ have different file lists');
for (const file of files) {
  const source = await readFile(new URL(file, src));
  const target = new URL(file, lib);
  if (!source.equals(await readFile(target))) throw Error(`Stale ${fileURLToPath(target)}. Run npm run sync.`);
}
console.log(`Byte parity OK · ${files.length} shared modules`);
