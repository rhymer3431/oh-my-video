import { existsSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, createDir, findPython, hashText, json, pathInside, run, writeJson } from "./common";
import { loadJob, verifySource } from "./job";
import { getShot, loadIR } from "./ir";

export function validROI(roi:unknown):number[]|undefined{
  if(roi===undefined||roi===null)return undefined;
  if(!Array.isArray(roi)||roi.length!==4||roi.some(n=>typeof n!=="number"||!Number.isFinite(n))||
     roi[0]<0||roi[1]<0||roi[2]<.04||roi[3]<.04||roi[0]+roi[2]>1.000001||roi[1]+roi[3]>1.000001)
    throw new Error("ROI must be normalized [x,y,width,height] within frame (minimum size .04)");
  return roi.map(n=>Number(n.toFixed(6)));
}
export async function measure(root:string,id:string,frames=5,verified=false,signal?:AbortSignal,region?:number[]){
  const job=loadJob(root),s=getShot(loadIR(root),id);
  if(!Number.isInteger(frames)||frames<1||frames>8)throw new Error("Frame count must be 1..8");
  if(!verified)await verifySource(job);
  const roi=validROI(region);
  const key=hashText(JSON.stringify([job.sourceHash,s.start,s.end,frames,roi||null,"motion.v2"])).slice(0,20);
  const path=join(root,"evidence",s.id,key);
  const output=join(path,"motion.json");
  if(existsSync(output)){
    const data=json(output);
    if(data.schema==="omv.motion.v2"&&data.frames.every((f:any)=>existsSync(pathInside(path,f.file,false))))return {id:"motion:"+id+":"+key,path,data,cached:true};
  }
  if(existsSync(path)){
    // Preserve partial failures; unique retry subdirectory.
    throw new Error("Incomplete evidence cache at "+path+"; inspect/remove partial result before retry");
  }
  createDir(path);
  await run(findPython(),[join(ROOT,"scripts/vision.py"),"measure",job.source,String(s.start),String(s.end),path,"--frames",String(frames),...(roi?["--roi",...roi.map(String)]:[])],{log:join(path,"run.log"),timeout:120000,signal});
  const data=json(output);
  return {id:"motion:"+id+":"+key,path,data,cached:false};
}
export function frameBlocks(result:Awaited<ReturnType<typeof measure>>,budget:number){
  let size=0;const blocks:any[]=[];const refs:string[]=[];
  for(const f of result.data.frames){
    const path=pathInside(result.path,f.file),bytes=statSync(path).size;
    if(bytes>700_000||size+bytes>2_000_000||blocks.length/2>=budget)continue;
    size+=bytes;
    const id=result.id+":"+f.file;refs.push(id);
    blocks.push({type:"text",text:"Evidence "+id+" requested t="+f.requested_s+"s decoder t="+f.decoder_s+"s"});
    blocks.push({type:"image",mimeType:"image/jpeg",data:readFileSync(path).toString("base64")});
  }
  return {blocks,refs,bytes:size};
}

