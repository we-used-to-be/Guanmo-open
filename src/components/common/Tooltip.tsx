import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

interface TooltipProps {
  content: ReactNode
  children: ReactNode
  className?: string
  onlyWhenTruncated?: boolean
}

function clamp(value:number,min:number,max:number) {
  return Math.min(Math.max(value,min),Math.max(min,max))
}

// A native modal is in the browser top layer; body-level z-index cannot cover it.
function TooltipBubble({trigger,content}:{trigger:HTMLElement;content:ReactNode}) {
  const ref=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    const element=ref.current
    if(!element)return
    const rect=trigger.getBoundingClientRect()
    const width=element.offsetWidth,height=element.offsetHeight
    const center=rect.left+rect.width/2
    const left=clamp(center-width/2,8,window.innerWidth-width-8)
    const below=rect.bottom+7
    const above=below+height>window.innerHeight-8 && rect.top-7-height>=8
    const top=clamp(above?rect.top-height-7:below,8,window.innerHeight-height-8)
    // A transformed modal may establish the fixed-position containing block.
    element.style.left=element.style.top='0'
    const origin=element.getBoundingClientRect()
    element.style.left=(left-origin.left)+'px'
    element.style.top=(top-origin.top)+'px'
    element.style.setProperty('--gm-tooltip-arrow-left',clamp(center-left,12,width-12)+'px')
    element.dataset.placement=above?'above':'below'
  },[trigger,content])
  return createPortal(<div ref={ref} role="tooltip" className="gm-tooltip"
    style={{maxWidth:Math.max(0,Math.min(264,window.innerWidth-16))}}>{content}</div>,trigger.closest('dialog[open]')??document.body)
}

function listenDismiss(hide:()=>void,element:HTMLElement) {
  const dialog=element.closest('dialog')
  // Only observe while a hint is pending/visible. A removed trigger need not emit pointerout.
  const observer=new MutationObserver(records=>{
    if(!element.isConnected||(dialog&&(!dialog.open||records.some(record=>record.type==='attributes'&&record.oldValue!==null))))hide()
  })
  observer.observe(document.body,{childList:true,subtree:true})
  if(dialog)observer.observe(dialog,{attributes:true,attributeFilter:['open'],attributeOldValue:true})
  const key=(event:KeyboardEvent)=>{if(event.key==='Escape')hide()}
  window.addEventListener('scroll',hide,true)
  window.addEventListener('resize',hide)
  window.addEventListener('keydown',key,true)
  return ()=>{
    observer.disconnect()
    window.removeEventListener('scroll',hide,true)
    window.removeEventListener('resize',hide)
    window.removeEventListener('keydown',key,true)
  }
}

export function Tooltip({content,children,className='',onlyWhenTruncated=false}:TooltipProps) {
  const triggerRef=useRef<HTMLSpanElement>(null)
  const pending=useRef<ReturnType<typeof setTimeout>|undefined>()
  const dismiss=useRef<(()=>void)|undefined>()
  const [trigger,setTrigger]=useState<HTMLElement|null>(null)
  const hide=()=>{
    clearTimeout(pending.current)
    pending.current=undefined
    dismiss.current?.()
    dismiss.current=undefined
    setTrigger(null)
  }
  const show=()=>{
    const element=triggerRef.current
    if(!element||pending.current!==undefined||trigger||
      (onlyWhenTruncated&&element.scrollWidth<=element.clientWidth))return
    dismiss.current=listenDismiss(hide,element)
    pending.current=setTimeout(()=>{
      pending.current=undefined
      if(element.isConnected)setTrigger(element)
      else hide()
    },320)
  }
  useEffect(()=>()=>{clearTimeout(pending.current);dismiss.current?.()},[])
  return <>
    <span ref={triggerRef} className={className} onMouseEnter={show} onMouseLeave={hide}
      onFocus={show} onBlur={hide}>{children}</span>
    {trigger&&<TooltipBubble trigger={trigger} content={content}/>}
  </>
}

export function GlobalTooltip(){
  const [tooltip,setTooltip]=useState<{trigger:HTMLElement;content:string}|null>(null)
  useEffect(()=>{
    let active:{element:HTMLElement;title:string}|undefined
    let timer:ReturnType<typeof setTimeout>|undefined
    let dismiss:(()=>void)|undefined
    const clear=()=>{
      dismiss?.()
      dismiss=undefined
      clearTimeout(timer)
      timer=undefined
      setTooltip(null)
      // Preserve a title changed by the owner while it was being displayed.
      if(active?.element.isConnected&&!active.element.hasAttribute('title'))active.element.setAttribute('title',active.title)
      active=undefined
    }
    const show=(target:EventTarget|null)=>{
      const element=target instanceof Element?target.closest<HTMLElement>('[title]'):null
      if(!element||active?.element===element)return
      clear()
      const title=element.getAttribute('title')
      if(!title)return
      element.removeAttribute('title')
      active={element,title}
      dismiss=listenDismiss(clear,element)
      timer=setTimeout(()=>{
        if(element.isConnected)setTooltip({trigger:element,content:title})
        else clear()
      },320)
    }
    const over=(event:PointerEvent)=>show(event.target)
    const out=(event:PointerEvent)=>{
      if(active&&!(event.relatedTarget instanceof Node&&active.element.contains(event.relatedTarget)))clear()
    }
    const focus=(event:FocusEvent)=>show(event.target)
    document.addEventListener('pointerover',over)
    document.addEventListener('pointerout',out)
    document.addEventListener('focusin',focus)
    document.addEventListener('focusout',clear)
    return ()=>{
      document.removeEventListener('pointerover',over)
      document.removeEventListener('pointerout',out)
      document.removeEventListener('focusin',focus)
      document.removeEventListener('focusout',clear)
      clear()
    }
  },[])
  return tooltip&&<TooltipBubble trigger={tooltip.trigger} content={tooltip.content}/>
}

export function TruncatedText({text,className=''}:{text:string;className?:string}) {
  return <Tooltip content={text} onlyWhenTruncated className={'min-w-0 truncate '+className}>{text}</Tooltip>
}
