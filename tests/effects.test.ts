import {beforeAll,afterAll,describe,expect,test} from "bun:test";
import {mkdtempSync,mkdirSync,rmSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {ROOT,findPython,run,json,writeJson} from "../src/common";
import {buildJob} from "../src/job";
import {loadIR} from "../src/ir";
import {analyzeEffects,loadEffects} from "../src/effects";
import {draft,buildManifest} from "../src/reconstruction";
import {simplifyKeys,enrichManifest} from "../src/effect-compiler";
import {applyRegion} from "../src/retarget";
import {reviewShot} from "../src/omp";
import {createMockModel} from "@oh-my-pi/pi-ai/providers/mock";
import type {EffectAnalysis} from "../src/effects";

let tmp:string,job:string,source:string,fxPath:string,fx:EffectAnalysis,truth:any;
beforeAll(async()=>{
  mkdirSync(join(ROOT,"out"),{recursive:true});
  tmp=mkdtempSync(join(ROOT,"out","test-fx-"));
  const fixture=join(tmp,"fixture");
  await run(findPython(),[join(ROOT,"tests/generate_effects.py"),fixture],{timeout:30000});
  source=join(fixture,"reference.mp4");truth=json(join(fixture,"truth.json"));job=join(tmp,"job");
  await buildJob({video:source,out:job,profile:"fast",workers:1});
  const r=await analyzeEffects(job,join(tmp,"effects"),{rate:24,maxSamples:120,maxRegions:5});
  fx=r.data;fxPath=r.summary.path;
},120000);
afterAll(()=>{if(tmp&&tmp.startsWith(join(ROOT,"out","test-fx-")))rmSync(tmp,{recursive:true,force:true});});

describe("v0.2 inverse graphics benchmark",()=>{
  test("all seven independent shapes and six moving point tracks recovered",()=>{
    expect(fx.shots).toHaveLength(1);
    const s=fx.shots[0];
    expect(s.error).toBeUndefined();
    expect(s.tracks).toHaveLength(7);
    expect(s.tracks.filter(t=>t.kind==="rectangle")).toHaveLength(1);
    expect(s.tracks.filter(t=>t.particle_candidate)).toHaveLength(6);
    expect(s.particle_field.track_count).toBe(6);
    expect(s.foreground_pixel_coverage).toBeGreaterThan(.9);
  });
  test("track centers and dimensions match independent authored geometry",()=>{
    const s=fx.shots[0],used=new Set<string>(),errs:number[]=[],sizes:number[]=[],opacity:number[]=[];
    for(const t of s.tracks){
      const first=t.samples[0],x=first.x*truth.width,y=first.y*truth.height;
      const matches=Object.entries(truth.objects) as [string,any[]][];
      const [id,points]=matches.sort(([,a],[,b])=>Math.hypot(x-a[0].x,y-a[0].y)-Math.hypot(x-b[0].x,y-b[0].y))[0];
      expect(used.has(id)).toBe(false);used.add(id);
      expect(t.samples).toHaveLength(72);
      for(const p of t.samples){
        const expected=points[Math.round(p.t*truth.fps)];
        errs.push(Math.hypot(p.x*truth.width-expected.x,p.y*truth.height-expected.y));
        sizes.push(Math.abs(p.w*truth.width-expected.w),Math.abs(p.h*truth.height-expected.h));
        if(id==="rectangle")opacity.push(Math.abs(p.opacity-expected.opacity));
      }
    }
    const mean=(x:number[])=>x.reduce((s,v)=>s+v,0)/x.length;
    expect(used.size).toBe(7);expect(mean(errs)).toBeLessThan(.7);expect(mean(sizes)).toBeLessThan(1);expect(mean(opacity)).toBeLessThan(.04);
  });
  test("actual bridge manifest has seven native graphics, six particle tracks and compressed keys",async()=>{
    const d=await draft(job,join(tmp,"draft"),{effects:fxPath});
    expect(d.bridgeValidated).toBe(true);
    const m=json(d.manifest),report=json(join(tmp,"draft","reconstruction-report.json"));
    expect(m.layers.filter((l:any)=>l.id.startsWith("fx_"))).toHaveLength(7);
    expect(report.effects.particleTrackLayers).toBe(6);
    expect(report.effects.retainedKeys).toBeLessThan(report.effects.rawSampleKeys/4);
    expect(m.layers.filter((l:any)=>l.id.startsWith("fx_")).every((l:any)=>l.animations.length>0)).toBe(true);
  },30000);
  test("incomplete foreground reconstruction is refused",()=>{
    const ir=loadIR(job),m=buildManifest(ir),low=structuredClone(fx);
    low.shots[0].foreground_pixel_coverage=.2;
    const r=enrichManifest(m.manifest,m.report,ir,low);
    expect(r.report.effects.nativePrimitiveLayers).toBe(0);
  });
  test("analysis provenance rejects modified source identity",async()=>{
    const wrong=structuredClone(fx);wrong.source_hash="bad";
    const p=join(tmp,"wrong.json");writeJson(p,wrong);
    await expect(loadEffects(job,p)).rejects.toThrow("does not match");
  });
  test("keyframe simplification retains a known error bound",()=>{
    const raw=Array.from({length:60},(_,i)=>({frame:i,value:i*i*.012}));
    const simplified=simplifyKeys(raw,.2);
    expect(simplified.length).toBeLessThan(raw.length);
    for(const key of raw){
      const idx=simplified.findIndex(p=>p.frame>=key.frame);
      if(idx===0)continue;
      const a=simplified[idx-1],b=simplified[idx];
      expect(Math.abs(key.value-(a.value+(b.value-a.value)*(key.frame-a.frame)/(b.frame-a.frame)))).toBeLessThanOrEqual(.2000001);
    }
  });
  test("relative motion can retarget an explicit unanimated shape only",()=>{
    const ir=loadIR(job),m=buildManifest(ir).manifest,s=fx.shots[0],l=m.layers[0];
    const region={id:"region_test",coverage:1,status:"coherent-motion-candidate",curve:{trajectory:Array.from({length:10},(_,i)=>({t:i/4,scale:1+i*.02,dx_canvas:i*.005,dy_canvas:0,rotation_deg:0}))}};
    const r=applyRegion(m,region,s,l.id);expect(r.channels).toBe(3);
    expect(l.animations.some((a:any)=>a.property==="scale.x")).toBe(true);
    expect(()=>applyRegion(m,region,s,l.id)).toThrow("already animated");
  });
  test("foreground QA uses complete samples, identity is perfect, empty candidate fails",async()=>{
    const same=join(tmp,"qa-same.json"),bad=join(tmp,"bad.mp4"),badQa=join(tmp,"qa-bad.json");
    await run(findPython(),[join(ROOT,"scripts/effect_qa.py"),source,source,fxPath,same,"--split","holdout"]);
    expect(json(same).foreground_iou).toBe(1);expect(json(same).shots[0].samples).toBe(36);
    await run("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","color=c=0x10111a:size=320x180:rate=24:duration=3","-c:v","libx264","-pix_fmt","yuv420p",bad]);
    await run(findPython(),[join(ROOT,"scripts/effect_qa.py"),source,bad,fxPath,badQa]);
    expect(json(badQa).foreground_iou).toBeLessThan(.01);
  },30000);
  test("OMP deep-analysis tool yields real measured evidence and stops on validated citation",async()=>{
    const s=fx.shots[0];
    const model=createMockModel({responses:[
      {content:[{type:"toolCall",name:"analyze_effects",arguments:{}}]},
      ctx=>{
        let evidenceId="";
        for(const msg of ctx.messages as any[]){
          if(msg.role!=="toolResult")continue;
          for(const c of msg.content||[])if(c.type==="text"){try{const d=JSON.parse(c.text);if(d.evidenceId?.startsWith("effects:"))evidenceId=d.evidenceId;}catch{}}
        }
        return {content:[{type:"toolCall",name:"submit_review",arguments:{claims:[{effect:"primitive tracking",description:"Measured sparse tracks",confidence:.7,evidence:[evidenceId],parameters:"image-space",uncertainties:"not source layers"}],uncertainty:"observed geometry"}}]};
      }
    ]});
    const r=await reviewShot(job,s.id,model,{streamFn:model.stream,requireVisual:false,calls:3});
    expect(r.status).toBe("accepted");expect(r.measuredRefs[0]).toStartWith("effects:");expect(model.calls).toHaveLength(2);
  },60000);
});

