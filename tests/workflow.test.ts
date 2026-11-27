import {beforeAll,afterAll,describe,test,expect} from "bun:test";
import {existsSync,mkdirSync,mkdtempSync,rmSync,readFileSync,writeFileSync} from "node:fs";
import {join,dirname} from "node:path";
import {ROOT,findPython,run,json,hashFile,writeJson} from "../src/common";
import {buildJob} from "../src/job";
import {verifyGraph,validateGraph,exportGraph,type EffectGraph} from "../src/effect-graph";

let temp:string,fixture:string,out:string,result:any;
beforeAll(async()=>{
  mkdirSync(join(ROOT,"out"),{recursive:true});temp=mkdtempSync(join(ROOT,"out","test-unified-"));fixture=join(temp,"fixture");
  mkdirSync(fixture);
  await run(findPython(),[join(ROOT,"tests/generate_effects.py"),join(fixture,"primitive")],{timeout:30000});
  await run(findPython(),[join(ROOT,"tests/generate_layers.py"),join(fixture,"advanced")],{timeout:30000});
  await run("ffmpeg",["-nostdin","-v","error","-i",join(fixture,"primitive","reference.mp4"),"-i",join(fixture,"advanced","layers.mp4"),"-i",join(fixture,"advanced","particles.mp4"),"-i",join(fixture,"advanced","matte.mp4"),"-filter_complex","[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]","-map","[v]","-c:v","libx264","-crf","10","-pix_fmt","yuv444p",join(fixture,"reference.mp4")],{timeout:30000});
},120000);
afterAll(()=>{if(temp&&temp.startsWith(join(ROOT,"out","test-unified-")))rmSync(temp,{recursive:true,force:true});});
async function cli(args:string[],env:Record<string,string>={}){
  const p=Bun.spawn([process.execPath,join(ROOT,"src/cli.ts"),...args],{cwd:ROOT,env:{...process.env,...env},stdout:"pipe",stderr:"pipe"});
  const [stdout,stderr,exit]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
  return {stdout,stderr,exit};
}
function success(r:{stdout:string;stderr:string;exit:number}){if(r.exit!==0)throw new Error(r.stderr+"\n"+r.stdout);return JSON.parse(r.stdout);}

describe("v0.5 integrated reconstruction",()=>{
  test("single command routes mixed effects, renders real FilmCraft project, and validates each scene",async()=>{
    out=join(temp,"reconstruction");
    result=success(await cli(["reconstruct","--video",join(fixture,"reference.mp4"),"--out",out,"--extract-assets","--auto-refine"]));
    expect(result.status).toBe("partial-reconstruction");
    const g=await verifyGraph(result.graph);
    expect(g.composition.frames).toBe(288);expect(g.composition.fps).toBe(24);
    for(const route of ["native-primitives","sprites","glow","matte"])expect(g.scenes.some(s=>s.route===route)).toBe(true);
    expect(g.scenes.every(s=>s.route!=="placeholder")).toBe(true);expect(g.nodes.some(x=>x.sourceDerived)).toBe(true);
    expect(result.export.reopened).toBe(true);expect(result.export.counts.graphic).toBeGreaterThan(1);expect(result.export.counts.media).toBeGreaterThan(3);expect(result.export.nativeKeyframes).toBeGreaterThan(50);
    expect(existsSync(result.project)).toBe(true);expect(existsSync(result.video)).toBe(true);
    expect(result.qa.durationErrorS).toBe(0);expect(result.qa.routeMeasured).toBe(g.scenes.length);
    const qa=json(result.qa.path);expect(qa.routes.find((s:any)=>s.route==="sprites").foreground_iou).toBeGreaterThan(.92);
    expect(qa.routes.find((s:any)=>s.route==="glow").relative_count_error).toBeLessThan(.25);
    expect(qa.routes.filter((s:any)=>s.route==="matte").every((s:any)=>s.coverage_mae<.02)).toBe(true);
    expect(result.refinement.accepted).toBe(true);expect(result.refinement.candidateIoU).toBeGreaterThan(result.refinement.initialIoU+.001);
    expect(result.qa.pixelGate).toBe(false);
  },120000);
  test("completed checkpoint is reused, then modified artifact is refused",async()=>{
    const state=json(join(out,"workflow.json")),hash=await hashFile(result.video);
    const r=success(await cli(["reconstruct","--out",out,"--resume"]));
    const after=json(join(out,"workflow.json"));
    expect(r.video).toBe(result.video);expect(await hashFile(r.video)).toBe(hash);
    expect(Object.fromEntries(Object.entries(after.stages).map(([k,v]:[string,any])=>[k,v.attempt]))).toEqual(Object.fromEntries(Object.entries(state.stages).map(([k,v]:[string,any])=>[k,v.attempt])));
    const s=success(await cli(["status","--job",out]));expect(s.locked).toBe(false);expect(s.status).toBe("partial-reconstruction");
    const original=result.graphSummary.path,bytes=readFileSync(original);
    try{
      writeFileSync(original,Buffer.concat([bytes,Buffer.from(" ")]));
      const bad=await cli(["reconstruct","--out",out,"--resume"]);expect(bad.exit).toBe(1);expect(bad.stderr).toContain("Checkpoint artifact changed");
    }finally{writeFileSync(original,bytes);}
    expect((await cli(["reconstruct","--out",out,"--resume","--quality","fast"])).exit).toBe(1);
  },30000);
  test("no source extraction by default and graph validator prevents overlap and unauthorized assets",async()=>{
    const o=join(temp,"no-extract");
    const r=success(await cli(["reconstruct","--job",result.job,"--out",o,"--plan-only"]));
    const g=await verifyGraph(r.graph);
    expect(r.status).toBe("planned");expect(r.project).toBeNull();expect(g.extractAssets).toBe(false);
    expect(g.nodes.some(n=>n.sourceDerived)).toBe(false);expect(g.scenes.some(s=>s.route==="sprites")).toBe(false);
    const dup=structuredClone(g),extra=structuredClone(dup.nodes[0]);extra.id="duplicate";if(extra.graphic)extra.graphic.id=extra.id;dup.nodes.push(extra);expect(()=>validateGraph(dup)).toThrow("overlap");
    const source=await verifyGraph(result.graph);source.extractAssets=false;expect(()=>validateGraph(source)).toThrow("Invalid media node");
    const path=result.graph,asset=source.nodes.find(n=>n.asset)!;
    const file=join(dirname(path),asset.asset!),bytes=readFileSync(file);
    try{writeFileSync(file,Buffer.concat([bytes,Buffer.from("x")]));await expect(verifyGraph(path)).rejects.toThrow("Graph media hash mismatch");}finally{writeFileSync(file,bytes);}
  },60000);
  test("failed exporter retries only that stage, saves native text and preserves source",async()=>{
    const job=join(temp,"text-job");await buildJob({out:job,video:join(fixture,"primitive","reference.mp4"),profile:"fast",workers:1});
    // Independently supplied test OCR cue, not a claim that OCR read the fixture.
    const ip=join(job,"ir.json"),ir=json(ip);
    ir.text=[{id:"test-cue",kind:"subtitle",text:"Example title",bbox:[.2,.7,.6,.14],t0:.25,t1:2.75,line_h:.1,style:{fill:"#ffffff",weight:1},
      anim_in:{kind:"fade_in",duration:.25},anim_out:{kind:"fade_out",duration:.25}}];writeJson(ip,ir);
    const o=join(temp,"retry"),args=["reconstruct","--job",job,"--out",o,"--quality","fast","--no-render"];
    const bad=await cli(args,{FILMCRAFT_CLI:join(temp,"not-installed")});expect(bad.exit).toBe(1);
    const s=json(join(o,"workflow.json"));expect(s.stages.export.status).toBe("failed");expect(s.stages.graph.status).toBe("complete");
    const r=success(await cli(["reconstruct","--out",o,"--resume"])),after=json(join(o,"workflow.json"));
    expect(after.stages.input.attempt).toBe(1);expect(after.stages.graph.attempt).toBe(1);expect(after.stages.export.attempt).toBe(2);
    expect(r.status).toBe("saved");expect(r.graphSummary.editableText).toBe(1);expect(r.export.reopened).toBe(true);
    const readback=json(join(dirname(r.project),"project-report.json"));
    expect(readback.layers.find((x:any)=>x.role==="text").keys.opacity).toBeGreaterThan(0);
  },60000);
});
