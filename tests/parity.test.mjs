import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile,readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const sources=(await readdir('src')).sort();
test('Standalone engine has neither obsolete copies nor missing modules',async()=>{
  assert.deepEqual((await readdir('docs/lib')).sort(),sources);
});
for(const file of sources) test(`Byte parity for ${file}`,async()=>{
  const node=await readFile('src/'+file), browser=await readFile('docs/lib/'+file);
  assert.ok(node.equals(browser));
  assert.ok(node.length>0);
});
test('Runtime, scripts and tests import only built-ins or local modules',async()=>{
  const manifest=JSON.parse(await readFile('package.json'));
  assert.equal(manifest.version,'2.0.0');
  assert.deepEqual(Object.keys({...manifest.dependencies,...manifest.devDependencies}),[]);
  const files=['server.mjs'];
  for(const dir of ['src','docs','scripts','tests']) for(const file of await readdir(dir)) {
    if(/\.m?js$/.test(file)) files.push(dir+'/'+file);
  }
  for(const file of files){
    const content=await readFile(file,'utf8');
    for(const [,specifier] of content.matchAll(/(?:^import\s+(?:[^;\n]+?from\s+)?|import\()['"]([^'"]+)['"]/gm)) {
      assert.match(specifier,/^(?:\.{1,2}\/|node:)/,file);
      if(file.startsWith('src/')||file.startsWith('docs/')) assert.ok(!specifier.startsWith('node:'),file);
    }
  }
});
test('The workbench has no external script, stylesheet or font references',async()=>{
  for(const file of (await readdir('docs')).filter(f=>/\.(css|html)$/.test(f))){
    const content=await readFile('docs/'+file,'utf8');
    assert.doesNotMatch(content,/(?:href=|src=|url\()\s*['"]?(?:https?:)?\/\//i);
  }
});
test('Submission media, secrets and QA files are ignored and untracked',()=>{
  const git=args=>execFileSync('git',args,{encoding:'utf8'}).trim().replaceAll('\\','/');
  const files=['sample.mp4','movie.mp3','bundle.zip','deck.pdf','.env','.env.live','.qa/probe','demo_frames_2026/frame.png','.local/test','artifact.tmp'];
  assert.deepEqual(git(['check-ignore','--no-index',...files]).split(/\r?\n/),files);
  const tracked=git(['ls-files']).split(/\r?\n/);
  assert.deepEqual(tracked.filter(f=>/(?:\.(?:mp4|mp3|zip|pdf|tmp|log)$|(?:^|\/)\.env(?:$|\.(?!example$))|(?:^|\/)(?:\.qa|\.local|demo_frames_2026)\/)/i.test(f)),[]);
});
