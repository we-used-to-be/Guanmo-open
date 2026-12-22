import {describe, expect, it} from 'vitest'
import {prepareReviewDraft} from '@/services/dailyReview/output'
import {parseEChartsOption} from '@/services/echartsOption'

const category={type:'category',data:['甲','乙','丙']}
const values=[10,100,1000]
const chart=(xAxis:unknown,yAxis:unknown,data=values)=>prepareReviewDraft(
  '```echarts\n'+JSON.stringify({xAxis,yAxis,series:[{type:'line',data}]})+'\n```',[])
const omitted='（不受支持的图表已省略）'
describe('daily review Cartesian axis semantics at publication',()=>{
  it.each(['x','y'])('keeps the %s log scale, base and bounds when passed to the chart renderer',axis=>{
    const log={type:'log',name:'耗时',logBase:2,min:1,max:1024,inverse:true}
    const result=axis==='y'?chart(category,log):chart(log,category)
    expect(result.startsWith('```echarts\n')).toBe(true)
    const parsed=parseEChartsOption(result.split('\n')[1])
    expect(parsed.ok && parsed.option[axis==='y'?'yAxis':'xAxis']).toEqual(log)
    expect(parsed.ok && parsed.option.series).toEqual([{type:'line',data:values}])
    expect(prepareReviewDraft(result,[])).toBe(result)
  })
  it('keeps the default log base implicit without converting log to linear',()=>{
    expect(JSON.parse(chart(category,{type:'log'}).split('\n')[1]).yAxis).toEqual({type:'log'})
  })
  it('handles labels on an implicit horizontal category axis',()=>{
    const result=JSON.parse(chart({type:'value',scale:true},{data:['甲','乙','丙'],inverse:true}).split('\n')[1])
    expect(result.yAxis).toEqual({...category,inverse:true})
    expect(result.xAxis).toEqual({type:'value',scale:true})
  })
  it.each([
    ['time instead of scalar values',category,{type:'time'},values],
    ['two value axes',{type:'value'},{type:'value'},values],
    ['two categories',category,category,values],
    ['unhandled array of axes',category,[{type:'log'}],values],
    ['negative log datum',category,{type:'log'},[10,-2,1000]],
    ['zero log datum',category,{type:'log'},[10,0,1000]],
    ['unsupported log base',category,{type:'log',logBase:1},values],
    ['excessive log base',category,{type:'log',logBase:100000},values],
    ['reversed bounds',category,{type:'value',min:5,max:2},values],
    ['invalid log minimum',category,{type:'log',min:0},values],
  ] as const)('explicitly omits %s instead of inventing a different axis',(_label,x,y,data)=>{
    expect(chart(x,y,[...data])).toBe(omitted)
  })
})
