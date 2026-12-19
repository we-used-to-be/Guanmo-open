import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, waitFor, within } from '@testing-library/react'

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), configure: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: bridge.invoke,
  Channel: class {},
}))
vi.mock('@/hooks/useTauri', () => ({ isTauri: () => true }))
vi.mock('@/services/secureStorage', () => ({ configureApiConnection: bridge.configure }))
import { externalApiFetch, setOriginAuthorizationPrompt } from '@/services/externalHttp'

const addr = 'https://synthetic.invalid'
const connection = { kind: 'chat' as const, protocol: 'openai-chat', baseUrl: addr + '/v1' }

function bridgeFixture(returnOrigin = addr) {
  let authorized = false
  bridge.configure.mockResolvedValue({configId: 'fixture', configured: false})
  bridge.invoke.mockImplementation(async(name, arg) => {
    if (name === 'external_http_stream') {
      arg.onEvent.onmessage(authorized
        ? {event:'start',status:204,headers:[]}
        : {event:'error',error:{code:'ORIGIN_NOT_AUTHORIZED',message:'untouched fixture',origin:returnOrigin}})
    } else if (name === 'authorize_api_origin') {
      authorized = true
      return addr
    }
    return undefined
  })
}
function fixture() {
  const host = document.createElement('dialog')
  host.dataset.dailyReviewAuthorizationHost = ''
  host.open = true
  document.body.append(host)
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
  Object.defineProperty(HTMLDialogElement.prototype,'close',{configurable:true,value:function(this:HTMLDialogElement){this.open=false}})
  return host
}
function calls(command:string) {return bridge.invoke.mock.calls.filter(args=>args[0]===command)}
afterEach(()=> {
  document.querySelectorAll('[data-daily-review-authorization-host]').forEach(el => el.remove())
  Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal')
  Reflect.deleteProperty(HTMLDialogElement.prototype,'close')
  vi.restoreAllMocks()
  bridge.invoke.mockReset()
})
describe('Daily Review recipient consent',()=>{
  it('mounts within the marked modal; focus Cancel; waits for explicit once-only approval',async()=>{
    bridgeFixture();const host=fixture()
    const sent=externalApiFetch(connection,'chat',{body:'chosen material fixture',authorizationHost:host})
    const nested=await waitFor(()=>{const element=host.querySelector('dialog[open]');expect(element).not.toBeNull();return element! as HTMLElement})
    expect(nested).toHaveTextContent(addr)
    expect(document.activeElement).toBe(within(nested).getByRole('button',{name:'取消'}))
    expect(calls('authorize_api_origin')).toHaveLength(0)
    fireEvent.click(within(nested).getByRole('button',{name:'仅本次'}))
    expect((await sent).status).toBe(204)
    expect(calls('authorize_api_origin')).toEqual([['authorize_api_origin',{request:{origin:addr,persistence:'session'}}]])
    expect(calls('external_http_stream')).toHaveLength(2)
    expect(host.querySelector('dialog')).toBeNull()
  })
  it('cancels from the consent Escape only, leaving the review and not retrying',async()=>{
    bridgeFixture();const host=fixture();const cancelled=vi.fn();host.addEventListener('cancel',cancelled)
    const sent=externalApiFetch(connection,'chat',{authorizationHost:host}).catch(e=>e)
    const nested=await waitFor(()=>{const el=host.querySelector('dialog[open]');expect(el).not.toBeNull();return el!})
    nested.dispatchEvent(new Event('cancel',{bubbles:true,cancelable:true}))
    expect(await sent).toMatchObject({code:'ORIGIN_NOT_AUTHORIZED'})
    expect(host.open).toBe(true)
    expect(cancelled).not.toHaveBeenCalled()
    expect(calls('authorize_api_origin')).toHaveLength(0)
    expect(calls('external_http_stream')).toHaveLength(1)
  })
  it('settles a waiting prompt when the generation signal aborts',async()=>{
    bridgeFixture();const host=fixture(), ctrl=new AbortController()
    const sent=externalApiFetch(connection,'chat',{signal:ctrl.signal,authorizationHost:host}).catch(e=>e)
    await waitFor(()=>expect(host.querySelector('dialog[open]')).not.toBeNull())
    ctrl.abort()
    await sent
    expect(host.querySelector('dialog')).toBeNull()
    expect(calls('authorize_api_origin')).toHaveLength(0)
    expect(calls('external_http_stream')).toHaveLength(1)
  })
  it('settles and never authorizes if the parent dialog closes while consent is pending',async()=>{
    bridgeFixture();const host=fixture()
    const sent=externalApiFetch(connection,'chat',{authorizationHost:host}).catch(e=>e)
    await waitFor(()=>expect(host.querySelector('dialog[open]')).not.toBeNull())
    host.open=false
    host.dispatchEvent(new Event('close'))
    expect(await sent).toMatchObject({name:'AbortError'})
    expect(host.querySelector('dialog')).toBeNull()
    expect(calls('authorize_api_origin')).toHaveLength(0)
    expect(calls('external_http_stream')).toHaveLength(1)
  })
  it('does not reuse ordinary consent or open a prompt for a different returned origin',async()=>{
    bridgeFixture('https://other-synthetic.invalid');const host=fixture()
    const generic=vi.fn(async()=> 'session' as const)
    const restore=setOriginAuthorizationPrompt(generic)
    try {
      await expect(externalApiFetch(connection,'chat',{authorizationHost:host})).rejects.toMatchObject({code:'ORIGIN_NOT_AUTHORIZED'})
      expect(host.querySelector('dialog')).toBeNull()
      expect(generic).not.toHaveBeenCalled()
      // A request not scoped to the review still uses the default consent path.
      expect((await externalApiFetch(connection,'chat',{})).status).toBe(204)
      expect(generic).toHaveBeenCalledWith('https://other-synthetic.invalid')
    } finally {restore()}
  })
})
