const schema={type:'object',additionalProperties:false,properties:{en:{type:'string'},ko:{type:'string'},words:{type:'array',items:{type:'object',additionalProperties:false,properties:{w:{type:'string'},meaning:{type:'string'},hanja:{type:'string'}},required:['w','meaning','hanja']}}},required:['en','ko','words']};
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');
 if(req.method!=='POST')return res.status(405).json({error:'POST only'});
 if(!process.env.OPENAI_API_KEY)return res.status(503).json({error:'OPENAI_API_KEY not configured'});
 const text=String(req.body?.text||'').trim();
 if(!text||text.length>400)return res.status(400).json({error:'문장은 1~400자로 입력하세요'});
 try{
  const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),25000);
  let response;
  try{response=await fetch('https://api.openai.com/v1/chat/completions',{method:'POST',signal:controller.signal,headers:{Authorization:`Bearer ${process.env.OPENAI_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:process.env.OPENAI_MODEL||'gpt-4o-mini',temperature:0.1,response_format:{type:'json_schema',json_schema:{name:'chinese_analysis',strict:true,schema}},messages:[{role:'system',content:'Translate Chinese to natural English and Korean. Segment into meaningful Chinese words. For each word give concise Korean meaning and Korean-style Hanja meaning and reading for its constituent characters, e.g. 하늘 천. Preserve original Chinese script. Return JSON only.'},{role:'user',content:text}]})});}finally{clearTimeout(timer)}
  if(!response.ok)return res.status(502).json({error:'번역 서비스 오류 ('+response.status+')'});
  const data=await response.json();const parsed=JSON.parse(data.choices?.[0]?.message?.content||'null');
  if(!parsed||typeof parsed.en!=='string'||typeof parsed.ko!=='string'||!Array.isArray(parsed.words))throw Error('Invalid model output');
  return res.status(200).json(parsed);
 }catch(e){return res.status(502).json({error:e.name==='AbortError'?'번역 시간 초과':'번역 처리 실패'})}
}
