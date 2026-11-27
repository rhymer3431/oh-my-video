import { existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { hashText, json, now, withLock, writeJson } from "./common";
import { loadIR } from "./ir";
import { loadJob } from "./job";
export async function indexMemory(root:string,store:string){
  const j=loadJob(root),ir=loadIR(root),file=resolve(store);
  const reviews=existsSync(join(root,"reviews.json"))?json(join(root,"reviews.json")):{};
  mkdirSync(dirname(file),{recursive:true});
  const lockDir=file+".lock-parent";mkdirSync(lockDir,{recursive:true});
  return withLock(lockDir,async()=>{
    const db=existsSync(file)?json(file):{schema:"omv.effect-memory.v1",items:{}};
    if(db.schema!=="omv.effect-memory.v1")throw new Error("Invalid memory schema");
    let indexed=0;
    for(const s of ir.shots){
      const r=reviews[s.id];
      if(r?.status!=="accepted")continue;
      for(const [i,c] of r.claims.entries()){
        const id=hashText([j.sourceHash,s.id,i,r.model,JSON.stringify(c)].join(":"));
        db.items[id]={id,sourceHash:j.sourceHash,shot:s.id,effect:c.effect,description:c.description,parameters:c.parameters,
          uncertainty:c.uncertainties,confidence:c.confidence,evidence:c.evidence,model:r.provider+"/"+r.model,
          status:"model-hypothesis-not-validated-reconstruction",job:resolve(root),updatedAt:now()};indexed++;
      }
    }
    writeJson(file,db);return {indexed,total:Object.keys(db.items).length,store:file};
  });
}
export function searchMemory(store:string,query:string,limit:number){
  if(!existsSync(store))return [];
  const terms=query.toLowerCase().split(/\s+/).filter(Boolean);
  const db=json(store);
  if(db.schema!=="omv.effect-memory.v1")throw new Error("Invalid memory schema");
  return Object.values(db.items).map((item:any)=>{
    const body=[item.effect,item.description,item.parameters].join(" ").toLowerCase();
    const score=terms.filter(t=>body.includes(t)).length;
    return {score,...item};
  }).filter((x:any)=>x.score>0).sort((a:any,b:any)=>b.score-a.score||b.confidence-a.confidence).slice(0,limit);
}

