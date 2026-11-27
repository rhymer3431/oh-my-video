import {beforeAll,afterAll,describe,expect,test} from "bun:test";
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,chmodSync,rmSync,existsSync} from "node:fs";
import {join} from "node:path";
import {ROOT,createDir,json,run,writeJson,pathInside,hashFile} from "../src/common";
import {buildJob,loadJob,verifySource} from "../src/job";
import {context,loadIR,normalize,schedule} from "../src/ir";
import {measure,frameBlocks} from "../src/evidence";
import {reviewShot,resolveModel} from "../src/omp";
import {createMockModel} from "@oh-my-pi/pi-ai/providers/mock";
import {buildManifest,draft} from "../src/reconstruction";
import {evaluate,iterate} from "../src/evaluation";
import {indexMemory,searchMemory} from "../src/memory";

let base:string,job:string,ref:string,bad:string;
const shot="shot_001";
beforeAll(async()=>{
  mkdirSync(join(ROOT,"out"),{recursive:true});
  base=mkdtempSync(join(ROOT,"out","test-"));
  ref=join(base,"reference.mp4");bad=join(base,"bad.mp4");job=join(base,"job");
  await run("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","testsrc2=size=320x180:rate=24:duration=1.5","-f","lavfi","-i","smptebars=size=320x180:rate=24:duration=1.5","-filter_complex","[0:v][1:v]concat=n=2:v=1:a=0[v]","-map","[v]","-c:v","libx264","-pix_fmt","yuv420p",ref]);
  await run("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","color=c=red:size=320x180:rate=24:duration=3","-c:v","libx264","-pix_fmt","yuv420p",bad]);
  await buildJob({video:ref,out:job,profile:"fast",workers:1});
},120000);
afterAll(()=>{if(base&&base.startsWith(join(ROOT,"out","test-")))rmSync(base,{recursive:true,force:true});});

const call=(name:string,args:Record<string,unknown>={})=>({type:"toolCall" as const,name,arguments:args});
const claim=(refs:string[])=>({claims:[{effect:"global motion",description:"A bounded hypothesis from motion evidence",confidence:.55,evidence:refs,parameters:"unknown",uncertainties:"May be layer movement"}],uncertainty:"No original project"});
function delivered(ctx:any){
  const refs:string[]=[];
  for(const m of ctx.messages){
    if(m.role!=="toolResult")continue;
    for(const c of m.content||[]){
      if(c.type!=="text")continue;
      try{const d=JSON.parse(c.text);if(typeof d.evidenceId==="string"&&d.evidenceId.startsWith("motion:"))refs.push(d.evidenceId);}catch{}
      const match=c.text.match(/^Evidence (motion:\S+) requested /);if(match)refs.push(match[1]);
    }
  }
  return [...new Set(refs)];
}

describe("real rea-video and normalized context",()=>{
  test("fresh real decompose has two shots",()=>{const ir=loadIR(job);expect(ir.shots.length).toBe(2);expect(ir.source.duration).toBeCloseTo(3,2);expect(ir.warnings).toEqual([]);});
  test("shot context excludes unrelated measurements",()=>{
    const ir=loadIR(job),s=context(ir,"evidence",shot) as any;
    expect(s.shot.id).toBe(shot);expect(s.measured).toBeDefined();expect(s.shots).toBeUndefined();
    expect((context(ir,"timeline") as any).shots).toHaveLength(2);
  });
  test("scheduler excludes completed IDs",()=>{const ir=loadIR(job);expect(schedule(ir,new Set([shot]),99).map(s=>s.id)).not.toContain(shot);});
  test("snapshot is verified and import cannot overwrite input",async()=>{
    const j=loadJob(job);expect(await verifySource(j)).toBe(ref);
    await expect(buildJob({video:ref,out:job})).rejects.toThrow("Refusing existing output");
    expect(()=>pathInside(job,"../escape")).toThrow();
  });
  test("import snapshot matches source and rejects different source",async()=>{
    const imported=join(base,"imported");await buildJob({analysis:join(job,"analysis"),video:ref,out:imported});
    expect(loadIR(imported).shots).toHaveLength(2);
    await expect(buildJob({analysis:join(job,"analysis"),video:bad,out:join(base,"wrong-import")})).rejects.toThrow("does not match");
  },30000);
});
describe("CV evidence",()=>{
  test("adaptive frames bounded, cached and real image bytes",async()=>{
    const r=await measure(job,shot,4);
    expect(r.data.sample_count).toBeGreaterThan(4);expect(r.data.frames).toHaveLength(4);
    expect(r.data.frames.every((f:any)=>f.requested_s>=0&&f.requested_s<loadIR(job).shots[0].end)).toBe(true);
    const blocks=frameBlocks(r,3);expect(blocks.refs).toHaveLength(3);expect(blocks.bytes).toBeGreaterThan(0);
    const cached=await measure(job,shot,4);expect(cached.cached).toBe(true);expect(cached.id).toBe(r.id);
  },30000);
  test("region-specific evidence uses a distinct cache and validates bounds",async()=>{
    const r=await measure(job,shot,4,false,undefined,[.1,.1,.7,.7]);
    expect(r.data.roi_normalized).toEqual([.1,.1,.7,.7]);
    expect(r.data.easing_fit).toBeDefined();
    expect(r.id).not.toBe((await measure(job,shot,4)).id);
    await expect(measure(job,shot,4,false,undefined,[.9,.9,.5,.5])).rejects.toThrow();
  },30000);
});
describe("actual OMP SDK agent loop with scripted model",()=>{
  test("local compatible model is built via OMP catalog policy",()=>{
    const m=resolveModel({provider:"local",model:"test-model",baseUrl:"http://127.0.0.1:8000/v1",image:true});
    expect(m.api).toBe("openai-completions");expect(m.input).toContain("image");expect(m.baseUrl).toBe("http://127.0.0.1:8000/v1");
  });
  test("measured evidence required; accepted submission stops further inference",async()=>{
    const model=createMockModel({responses:[
      {content:[call("submit_review",claim(["rea:"+shot]))]},
      {content:[call("measure_motion")]},
      ctx=>({content:[call("submit_review",claim(delivered(ctx)))]}),
    ]});
    const r=await reviewShot(job,shot,model,{streamFn:model.stream,calls:5,frames:4,requireVisual:false});
    console.log("OMP text fixture",JSON.stringify({status:r.status,calls:r.modelCalls,tools:r.toolCalls,reason:r.stopReason,error:r.error}));
    expect(r.status).toBe("accepted");expect(r.modelCalls).toBe(3);expect(model.calls).toHaveLength(3);expect(r.measuredRefs.length).toBeGreaterThan(0);
    expect(model.calls.every(c=>!c.context.tools?.some(t=>t.name==="bash"))).toBe(true);
    writeJson(join(job,"reviews.json"),{[shot]:r});
  },30000);
  test("vision requires an actual image evidence citation",async()=>{
    const model=createMockModel({responses:[
      {content:[call("inspect_frames")]},
      ctx=>({content:[call("submit_review",claim(delivered(ctx)))]}),
    ]});model.input.push("image");
    const r=await reviewShot(job,shot,model,{streamFn:model.stream,calls:4,frames:4,requireVisual:true});
    console.log("OMP vision fixture",JSON.stringify({status:r.status,calls:r.modelCalls,visualRefs:r.visualRefs.length,error:r.error}));
    expect(r.status).toBe("accepted");expect(r.visualRefs.length).toBeGreaterThan(0);expect(r.imageBytes).toBeGreaterThan(0);
    expect(model.calls).toHaveLength(2);
  },30000);
  test("explicit gate refuses extra model call when budget exhausted",async()=>{
    const model=createMockModel({handler:()=>({content:[call("get_shot_context")]})});
    const r=await reviewShot(job,shot,model,{streamFn:model.stream,calls:1,frames:3,requireVisual:false});
    expect(r.status).not.toBe("accepted");expect(r.modelCalls).toBe(1);expect(model.calls).toHaveLength(1);expect(r.stopReason).toBe("model-call budget exhausted");
  },30000);
});
describe("editor adapter and evaluation",()=>{
  test("manifest represents measured text as native editable layers and warns about base assets",()=>{
    const ir=loadIR(job);
    const r=buildManifest({...ir,text:[{id:"test",text:"HELLO",t0:0,t1:.5,bbox:[.1,.2,.5,.1],style:{fill:"#FFFFFF"}}]});
    expect(r.report.editableText).toBe(1);expect(r.report.placeholderBackgrounds).toBe(2);expect(r.manifest.layers.some(x=>x.type==="text"&&x.text==="HELLO")).toBe(true);
    expect(r.report.unsupportedShots.every(x=>x.requiresBaseAsset)).toBe(true);
  });
  test("actual existing bridge validator accepts generated manifest",async()=>{
    const r=await draft(job,join(base,"draft"));expect(r.bridgeValidated).toBe(true);expect(r.editableText).toBe(0);
  },30000);
  test("same-content comparison positive and negative controls",async()=>{
    const good=await evaluate(job,ref,join(base,"qa-good"),{samples:3});expect(good.passed).toBe(true);expect(good.score).toBeCloseTo(1,4);
    const wrong=await evaluate(job,bad,join(base,"qa-bad"),{samples:3});expect(wrong.passed).toBe(false);expect(wrong.failures.length).toBeGreaterThan(0);
  },60000);
  test("style timing uses actual rea-video comparison",async()=>{
    const r=await evaluate(job,ref,join(base,"qa-style"),{mode:"style",profile:"fast",workers:1});
    expect(r.passed).toBe(true);expect(r.score).toBeCloseTo(1,4);
  },120000);
  test("bounded render loop consumes failure feedback and stops on pass",async()=>{
    // Fixture renderer uses synthetic negative/positive controls, not a production reconstruction.
    const renderer=join(base,"fixture-renderer.py");
    writeFileSync(renderer,"#!/usr/bin/env python3\nimport argparse,json,shutil\np=argparse.ArgumentParser();p.add_argument('--job');p.add_argument('--feedback');p.add_argument('--output');a=p.parse_args()\nf=json.load(open(a.feedback));assert f['round']==0 or f['failures']\nshutil.copyfile("+JSON.stringify(bad)+" if f['round']==0 else "+JSON.stringify(ref)+",a.output)\n");chmodSync(renderer,0o755);
    const r=await iterate(job,join(base,"loop"),{renderer,rounds:3,eval:{samples:3}});
    expect(r.status).toBe("passed");expect(r.rounds).toHaveLength(2);expect(r.rounds[0].passed).toBe(false);expect(r.best.round).toBe(2);
  },60000);
  test("memory stores review claims as hypotheses, not facts",async()=>{
    const p=join(base,"memory.json");const r=await indexMemory(job,p);
    expect(r.indexed).toBeGreaterThan(0);expect(searchMemory(p,"motion",3)[0].status).toBe("model-hypothesis-not-validated-reconstruction");
  });
});

