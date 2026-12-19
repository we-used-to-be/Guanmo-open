// Only local selection/collection code can supply a link. Never infer one
// from a title, pasted text, model output, or an imported material property.
const paths=new WeakMap<object,string>()

export function bindReviewDocument<T extends object>(material:T,path?:string):T {
  if(path)paths.set(material,path)
  return material
}

export function copyReviewDocument<T extends object>(original:T,copy:T):T {
  return bindReviewDocument(copy,paths.get(original))
}

export function documentLinks(materials:readonly {text:string}[]):string {
  const links=new Map<string,string>()
  for(const item of materials){
    if(!item.text.trim())continue
    const path=paths.get(item)?.replace(/\\/g,'/').replace(/^\/\/\?\/(?=[a-z]:\/)/i,'')
    if(!path||!/^([a-z]:)?\/(?!\/)/i.test(path)||!/[.]md$/i.test(path)||
      /[\p{Cc}\p{Cf}]/u.test(path)||path.split('/').some(part=>part==='.'||part==='..'))continue
    const windows=/^[a-z]:/i.test(path)
    const id=windows?path.toLowerCase():path
    if(links.has(id))continue
    const name=path.slice(path.lastIndexOf('/')+1).replace(/([\\[\]*_`<>~&$])/g,'\\$1')
    const encoded=path.split('/').map(part=>encodeURIComponent(part).replace(/\(/g,'%28').replace(/\)/g,'%29')).join('/')
    links.set(id,'- ['+name+']('+(windows?'':'file%3A//')+encoded+')')
  }
  return links.size?'\n\n'+[...links.values()].join('\n')+'\n':''
}
