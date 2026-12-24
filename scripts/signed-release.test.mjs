import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, writeFile, readFile, rm, readdir} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {releaseFiles, verifyRelease, writeManifests} from './signed-release.mjs'

test('stable tag must match a canonical numeric version', () => {
  for (const bad of ['v01.2.3','1.2.3','v1.2','v1.2.3-beta.1','v1.2.3/../x','v1.2.3\n']) assert.throws(()=>releaseFiles(bad))
  assert.deepEqual(releaseFiles('v1.2.3'), {nsis:'Guanmo-1.2.3-x64-setup.exe',msi:'Guanmo-1.2.3-x64.msi',portable:'guanmo-portable-v1.2.3-x64.zip'})
})

const cli=process.env.GUANMO_TEST_TAURI_CLI || path.resolve('node_modules/@tauri-apps/cli/tauri.js')
const hasMinisign=spawnSync('minisign',['-v']).status===0
function runCli(args,env) {
  const r=spawnSync(process.execPath,[cli,'signer',...args],{env,encoding:'utf8'})
  if(r.status!==0) throw Error('Tauri test signer failed ('+r.status+'); secret-bearing output suppressed')
}
test('real Tauri signatures: all channels; verify before publishing; reject corruption and substitution', {skip:!hasMinisign && !process.env.GUANMO_REQUIRE_RELEASE_TEST}, async()=>{
  assert.ok(hasMinisign, 'minisign required')
  const tmp=await mkdtemp(path.join(os.tmpdir(),'guanmo-signing-test-'))
  // No production credentials are used, echoed, or placed in the repository.
  const password='throwaway-integration-test'
  const key=path.join(tmp,'fixture.key')
  const env={...process.env}; delete env.TAURI_SIGNING_PRIVATE_KEY; delete env.TAURI_SIGNING_PRIVATE_KEY_PATH
  try {
    runCli(['generate','--ci','-p',password,'-w',key],env)
    env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD=password; env.TAURI_SIGNING_PRIVATE_KEY_PATH=key
    const pub=(await readFile(key+'.pub','utf8')).trim()
    const dir=await mkdtemp(path.join(tmp,'assets-')), tag='v1.2.3'
    const files=releaseFiles(tag)
    for(const [channel,name] of Object.entries(files)){
      const asset=path.join(dir,name); await writeFile(asset,'test data '+channel); runCli(['sign',asset],env)
    }
    await writeManifests(dir,tag,pub)
    assert.equal((await readdir(dir)).length,9)
    await verifyRelease(dir,tag,pub)
    const nsisPath=path.join(dir,'update-nsis.json'), initial=await readFile(nsisPath,'utf8')
    const manifest=JSON.parse(initial), item=manifest.platforms['windows-x86_64']
    assert.equal(manifest.version,'1.2.3')
    assert.equal(item.url,'https://github.com/we-used-to-be/Guanmo-open/releases/download/v1.2.3/'+files.nsis)
    item.url='https://example.com/elsewhere'
    await writeFile(nsisPath,JSON.stringify(manifest)); await assert.rejects(verifyRelease(dir,tag,pub)); await writeFile(nsisPath,initial)
    await assert.rejects(verifyRelease(dir,tag,'')); await writeFile(path.join(dir,'extra.exe'),'extra'); await assert.rejects(verifyRelease(dir,tag,pub)); await rm(path.join(dir,'extra.exe'))
    await writeFile(path.join(dir,files.nsis),'test data portable'); await assert.rejects(verifyRelease(dir,tag,pub))
    // Even a correctly signed portable pair must not be accepted as the setup asset.
    await writeFile(path.join(dir,files.nsis+'.sig'),await readFile(path.join(dir,files.portable+'.sig')))
    await assert.rejects(writeManifests(dir,tag,pub))
    await rm(path.join(dir,files.nsis+'.sig')); await assert.rejects(writeManifests(dir,tag,pub))
  } finally { await rm(tmp,{recursive:true,force:true}) }
})
