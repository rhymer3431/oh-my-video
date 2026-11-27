import {beforeAll,afterAll,describe,expect,test} from "bun:test";
import {mkdtempSync,mkdirSync,rmSync,existsSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {ROOT,findPython,run,json,writeJson} from "../src/common";
import {buildJob} from "../src/job";
import {analyzeAdvanced,loadAdvanced,layerProject,layerQA,renderParticles,particleQA,renderMatte} from "../src/advanced";
import {reviewShot} from "../src/omp";
import {createMockModel} from "@oh-my-pi/pi-ai/providers/mock";

let temp:string,fixture:string,lj:string,pj:string,la:string,pa:string;
beforeAll(async()=>{
  mkdirSync(join(ROOT,"out"),{recursive:true});
  temp=mkdtempSync(join(ROOT,"out","test-v3-"));fixture=join(temp,"fixture");
  await run(findPython(),[join(ROOT,"tests/generate_layers.py"),fixture],{timeout:60000});
  lj=join(temp,"layer-job");pj=join(temp,"particle-job");
  await buildJob({video:join(fixture,"layers.mp4"),out:lj,profile:"fast",workers:1});
  await buildJob({video:join(fixture,"particles.mp4"),out:pj,profile:"fast",workers:1});
  la=join(temp,"layers");pa=join(temp,"particles");
  await analyzeAdvanced(lj,la,"layers",{shot:"shot_001",extract:true});
  await analyzeAdvanced(pj,pa,"particles",{shot:"shot_001"});
},120000);
afterAll(()=>{if(temp&&temp.startsWith(join(ROOT,"out","test-v3-")))rmSync(temp,{recursive:true,force:true});});

describe("v0.3 static plate, native media motion and procedural effects",()=>{
  test("textured-background sprite separation matches authored geometry",()=>{
    const a=json(join(la,"analysis.json")),truth=json(join(fixture,"truth-layers.json"));expect(a.status).toBe("separated-candidate");
    expect(a.tracks).toHaveLength(2);expect(a.foreground_explained_fraction).toBeGreaterThan(.95);
    const names=new Set<string>(),err:number[]=[];
    for(const t of a.tracks){
      expect(t.holdout_mask_iou).toBeGreaterThan(.95);expect(t.holdout_mae).toBeLessThan(.025);
      const first=t.samples[0];const [name,points]=(Object.entries(truth.objects) as [string,any[]][]).sort(([,x],[,y])=>Math.hypot(first.x*320-x[0].x,first.y*180-x[0].y)-Math.hypot(first.x*320-y[0].x,first.y*180-y[0].y))[0];
      names.add(name);
      for(const p of t.samples){const q=points[Math.round(p.t*24)];err.push(Math.hypot(p.x*320-q.x,p.y*180-q.y));}
    }
    expect(names.size).toBe(2);expect(err.reduce((a,b)=>a+b,0)/err.length).toBeLessThan(.7);
  });
  test("source texture extraction is explicit and verified",async()=>{
    const plain=join(temp,"plain");await analyzeAdvanced(lj,plain,"layers",{shot:"shot_001"});
    expect(existsSync(join(plain,"plate.png"))).toBe(false);
    await expect(layerProject(lj,plain,join(temp,"refused"))).rejects.toThrow("Accepted extraction required");
    const plate=join(la,"plate.png"),old=readFileSync(plate);
    try{writeFileSync(plate,Buffer.concat([old,Buffer.from("changed")]));await expect(loadAdvanced(lj,la,"layers")).rejects.toThrow("Modified extracted asset");}
    finally{writeFileSync(plate,old);}
  },30000);
  test("actual native FilmCraft Motion keyframes persist and render correctly",async()=>{
    const project=join(temp,"native-layer");const p=await layerProject(lj,la,project,{render:true});
    expect(p.status).toBe("exported");expect(p.layers).toHaveLength(3);expect(p.reopened).toBe(true);
    expect(p.layers.slice(1).every((l:any)=>l.keyframes_reopened>0&&l.keyframes_written===l.keyframes_reopened)).toBe(true);
    const q=await layerQA(lj,la,join(project,"filmcraft.mp4"),join(temp,"native-layer-qa"));
    expect(q.passed).toBe(true);expect((q as any).iou).toBeGreaterThan(.92);
  },60000);
  test("glow-field statistics recover observed count, nonzero drift and peak coverage",()=>{
    const d=json(join(pa,"analysis.json")),truth=json(join(fixture,"truth-particles.json"));
    expect(d.status).toBe("glow-field-candidate");expect(d.peak_explained_bright_fraction).toBeGreaterThan(.7);
    expect(Math.abs(d.median_detected_count-truth.count)/truth.count).toBeLessThan(.3);
    expect(Math.abs(d.drift_canvas_per_s[0]*320-truth.velocity_median_px_s[0])).toBeLessThan(5);
    expect(Math.abs(d.drift_canvas_per_s[1]*180-truth.velocity_median_px_s[1])).toBeLessThan(5);
  });
  test("procedural glow uses no source footage and native Screen blend reopens",async()=>{
    const out=join(temp,"glow-render");
    const r=await renderParticles(join(pa,"recipe.json"),out,{width:320,height:180,fps:24,duration:3,project:true,render:true,blend:"screen"});
    expect(r.project.reopened).toBe(true);expect(r.project.layers[1].blend).toBe("screen");
    const q=await particleQA(pj,"shot_001",join(out,"filmcraft","filmcraft.mp4"),join(temp,"particle-qa"));
    expect(q.status).toBe("measured");expect((q as any).relative_count_error).toBeLessThan(.25);expect((q as any).drift_l2_canvas_per_s).toBeLessThan(.025);
  },60000);
  test("complex textured layer fixture is not accepted as a glow field",async()=>{
    const d=await analyzeAdvanced(lj,join(temp,"not-glow"),"particles",{shot:"shot_001"});
    expect(d.status).toBe("unsupported-glow-field");expect(existsSync(join(temp,"not-glow","recipe.json"))).toBe(false);
  },30000);
  test("matte model recognizes irregular cover and refuses uniform fade",async()=>{
    for(const [name,accepted] of [["matte",true],["uniform-fade",false]] as const){
      const dir=join(temp,name);mkdirSync(dir);
      await run(findPython(),[join(ROOT,"scripts/ink_matte.py"),"analyze",join(fixture,name+".mp4"),"0","3",dir]);
      const d=json(join(dir,"analysis.json"));
      expect(d.status).toBe(accepted?"dark-matte-candidate":"unsupported-dark-matte");
      if(accepted){
        expect(d.coverage_change).toBeGreaterThan(.3);expect(d.field_fit.tested).toBe(16);
        const r=await renderMatte(join(dir,"recipe.json"),join(temp,"matte-render"),{width:320,height:180,fps:24,duration:3,project:true,render:true});
        expect(r.coverage_mae).toBeLessThan(.002);expect((r as any).project.reopened).toBe(true);
      }
    }
  },60000);
  test("OMP advanced analysis gives real scoped numeric evidence without extraction",async()=>{
    const model=createMockModel({responses:[
      {content:[{type:"toolCall",name:"analyze_advanced",arguments:{mode:"layers"}}]},
      ctx=>{
        let ref="";
        for(const m of ctx.messages as any[]){if(m.role!=="toolResult")continue;for(const c of m.content||[]){if(c.type!=="text")continue;try{const d=JSON.parse(c.text);if(d.evidenceId?.startsWith("advanced:"))ref=d.evidenceId;}catch{}}}
        return {content:[{type:"toolCall",name:"submit_review",arguments:{claims:[{effect:"static background",description:"Measured separable sprite candidates",confidence:.8,evidence:[ref],parameters:"observed trajectories",uncertainties:"not original layers"}],uncertainty:"opaque hypothesis"}}]};
      }
    ]});
    const r=await reviewShot(lj,"shot_001",model,{streamFn:model.stream,calls:3,requireVisual:false});
    expect(r.status).toBe("accepted");expect(r.measuredRefs[0]).toStartWith("advanced:");expect(r.modelCalls).toBe(2);
  },60000);
});

