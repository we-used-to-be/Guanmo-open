// Release-only tooling. Crypto is delegated to the Tauri signer and the official minisign verifier.
import {spawnSync} from 'node:child_process'
import {lstat, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'

const repo = 'https://github.com/we-used-to-be/Guanmo-open'
export function releaseFiles(tag) {
  if(typeof tag !== 'string' || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag) || tag.trim()!==tag)
    throw Error('Expected an exact stable vMAJOR.MINOR.PATCH tag')
  const v=tag.slice(1)
  return {nsis:`Guanmo-${v}-x64-setup.exe`,msi:`Guanmo-${v}-x64.msi`,portable:`guanmo-portable-${tag}-x64.zip`}
}

function decode(value) {
  if(typeof value!=='string') throw Error('Missing signing data')
  const s=value.trim(), b=Buffer.from(s,'base64')
  if(!s || s.length>32000 || b.toString('base64')!==s) throw Error('Invalid Tauri signature/key format')
  return b
}
async function requireFile(file) {
  const st=await lstat(file)
  if(!st.isFile() || st.size===0) throw Error('Missing/empty artifact: '+path.basename(file))
}
async function manifests(dir, tag, publicKey) {
  const files=releaseFiles(tag), key=decode(publicKey)
  const temp=await mkdtemp(path.join(tmpdir(),'guanmo-verify-'))
  const keyFile=path.join(temp,'updater.pub'), signatureFile=path.join(temp,'updater.sig')
  const result={}
  try {
    await writeFile(keyFile,key,{mode:0o600})
    for(const [channel,name] of Object.entries(files)) {
      const asset=path.join(dir,name)
      await requireFile(asset); await requireFile(asset+'.sig')
      const signature=(await readFile(asset+'.sig','utf8')).trim(), decoded=decode(signature)
      await writeFile(signatureFile,decoded,{mode:0o600})
      const checked=spawnSync('minisign',['-V','-q','-m',asset,'-p',keyFile,'-x',signatureFile],{stdio:'pipe'})
      if(checked.status!==0) throw Error('Update verification failed for '+name+'; verify configured public key and minisign availability')
      const comment=decoded.toString('utf8').split(/\r?\n/)[2] || ''
      if (!comment.startsWith('trusted comment: ') || !comment.slice(17).split('\t').some(v=>v==='file:'+name))
        throw Error('Signature does not bind this channel/version filename: '+name)
      result['update-'+channel+'.json']={version:tag.slice(1),platforms:{'windows-x86_64':{url:`${repo}/releases/download/${tag}/${name}`,signature}}}
    }
    return result
  } finally { await rm(temp,{recursive:true,force:true}) }
}
export async function writeManifests(dir,tag,key) {
  // Verify every package first; a partial result is never ready for publication.
  const results=await manifests(dir,tag,key)
  for(const [name,body] of Object.entries(results)) await writeFile(path.join(dir,name),JSON.stringify(body,null,2)+'\n')
}
export async function verifyRelease(dir,tag,key) {
  const expected=await manifests(dir,tag,key)
  const allowed=[...Object.keys(expected),...Object.values(releaseFiles(tag)).flatMap(f=>[f,f+'.sig'])].sort()
  if(!isDeepStrictEqual((await readdir(dir)).sort(),allowed)) throw Error('Unexpected or missing release assets')
  for(const [name,body] of Object.entries(expected)) {
    const file=path.join(dir,name); await requireFile(file)
    if(!isDeepStrictEqual(JSON.parse(await readFile(file,'utf8')),body)) throw Error('Invalid release manifest: '+name)
  }
}
if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  const [command,dir,tag]=process.argv.slice(2)
  if(!['prepare','verify'].includes(command) || !dir || !tag) throw Error('Usage: signed-release.mjs <prepare|verify> <asset-directory> <tag>')
  if(command==='prepare') await writeManifests(dir,tag,process.env.GUANMO_UPDATE_PUBKEY)
  await verifyRelease(dir,tag,process.env.GUANMO_UPDATE_PUBKEY)
  console.log('All three update channels, package signatures, target names and release manifests verified.')
}
