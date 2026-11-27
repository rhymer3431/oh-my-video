import {copyFileSync,existsSync,mkdirSync} from "node:fs";
import {join,resolve} from "node:path";
import {ROOT,createDir,findPython,hashFile,json,pathInside,run,writeJson} from "./common";
import {loadIR,type VideoIR} from "./ir";
import {loadJob} from "./job";
import {buildManifest} from "./reconstruction";
import {enrichManifest} from "./effect-compiler";
import {loadEffects,type EffectAnalysis} from "./effects";
import {loadAdvanced,renderMatte,renderParticles,type AdvancedMode} from "./advanced";

export type Route="native-primitives"|"sprites"|"glow"|"matte"|"placeholder";
export type GraphNode={id:string;kind:"graphic"|"media";role:string;shot:string|null;start:number;duration:number;track:number;graphic?:any;asset?:string;assetHash?:string;keys?:Record<string,[number,number|number[]][]>;blend?:"normal"|"screen"|"add";sourceDerived?:boolean};
export type GraphScene={id:string;start:number;duration:number;referenceStart:number;referenceEnd:number;route:Route;reason:string;evidence:Record<string,any>;recipe?:string;recipeHash?:string};
export type EffectGraph={schema:"omv.effect-graph.v2";sourceHash:string;irHash:string;extractAssets:boolean;composition:{width:number;height:number;fps:number;frames:number};scenes:GraphScene[];nodes:GraphNode[];limitations:string[]};
export type AdvancedResult=Partial<Record<AdvancedMode,string>>;

export function draftBasis(ir:VideoIR,fx:EffectAnalysis,opts:{fps?:number;font?:string}={}){
  const factor=Math.min(1,1920/ir.source.width,1080/ir.source.height);
  const even=(x:number)=>Math.max(2,Math.floor(x*factor/2)*2);
  const w=even(ir.source.width),h=even(ir.source.height),fps=opts.fps??Math.min(60,Math.round(ir.source.fps));
  if(w<64||h<64||!Number.isInteger(fps)||fps<1||fps>60)throw new Error("Unified reconstruction requires >=64 px output dimensions and integer FPS 1..60");
  const scaled={...ir,source:{...ir.source,width:w,height:h}};
  const base=buildManifest(scaled,{fps,font:opts.font});
  return enrichManifest(base.manifest,base.report,scaled,fx);
}
export function nativeShotIds(basis:ReturnType<typeof draftBasis>){
  return new Set<string>(basis.report.effects.shots.filter((s:any)=>s.status==="native-primitive-approximation"&&s.exported>0).map((s:any)=>s.id));
}
const overlap=(a:{start:number;duration:number},b:{start:number;duration:number})=>a.start<b.start+b.duration&&b.start<a.start+a.duration;
const validColor=(x:any)=>typeof x==="string"&&/^#[a-f0-9]{6}$/i.test(x);

export function validateGraph(g:EffectGraph){
  const c=g.composition;
  if(g.schema!=="omv.effect-graph.v2"||!c||![c.width,c.height,c.fps,c.frames].every(Number.isInteger)||c.width<64||c.width>1920||c.height<64||c.height>1080||c.width%2||c.height%2||c.fps<1||c.fps>60||c.frames<1)throw new Error("Invalid graph composition");
  let end=0;const scenes=new Map<string,GraphScene>();
  for(const s of g.scenes){
    if(!/^[a-zA-Z0-9_-]+$/.test(s.id)||scenes.has(s.id)||s.start!==end||!Number.isInteger(s.duration)||s.duration<1||!["native-primitives","sprites","glow","matte","placeholder"].includes(s.route)||!Number.isFinite(s.referenceStart)||!Number.isFinite(s.referenceEnd)||s.referenceEnd<=s.referenceStart)throw new Error("Invalid graph scene "+s.id);
    scenes.set(s.id,s);end+=s.duration;
  }
  if(end!==c.frames)throw new Error("Graph timeline is incomplete");
  const ids=new Set<string>(),tracks=new Map<number,GraphNode[]>();
  for(const l of g.nodes){
    if(!/^[a-zA-Z0-9_-]+$/.test(l.id)||ids.has(l.id)||!Number.isInteger(l.start)||!Number.isInteger(l.duration)||l.start<0||l.duration<1||l.start+l.duration>c.frames||!Number.isInteger(l.track)||l.track<0||l.track>63)throw new Error("Invalid graph node "+l.id);
    ids.add(l.id);
    if(l.shot!==null){const s=scenes.get(l.shot);if(!s||l.start<s.start||l.start+l.duration>s.start+s.duration)throw new Error("Node outside scene "+l.id);}
    if(l.kind==="media"){
      if(!l.asset||!l.assetHash||!/^assets\/[a-zA-Z0-9_.-]+$/.test(l.asset)||!/^([a-f0-9]{64})$/.test(l.assetHash)||l.sourceDerived&&!g.extractAssets||!["normal","screen","add"].includes(l.blend||"normal"))throw new Error("Invalid media node "+l.id);
      for(const [name,keys] of Object.entries(l.keys||{})){
        if(!["position","scale","scale_width","rotation"].includes(name)||!keys.length)throw new Error("Invalid media keys");
        let last=-1;for(const [f,v] of keys){if(!Number.isInteger(f)||f<l.start||f>=l.start+l.duration||f<=last||!(name==="position"?Array.isArray(v)&&v.length===2&&v.every(Number.isFinite):typeof v==="number"&&Number.isFinite(v)))throw new Error("Invalid media key");last=f;}
      }
    }else if(l.kind==="graphic"){
      const a=l.graphic;if(!a||!["text","rectangle","ellipse"].includes(a.type)||a.id!==l.id||a.startFrame!==l.start||a.durationFrames!==l.duration||a.z!==l.track)throw new Error("Invalid graphic node "+l.id);
    }else throw new Error("Unknown node kind");
    const t=tracks.get(l.track)||[];t.push(l);tracks.set(l.track,t);
  }
  for(const t of tracks.values()){
    t.sort((a,b)=>a.start-b.start);
    for(let i=1;i<t.length;i++)if(overlap(t[i-1],t[i]))throw new Error("Graph track overlap "+t[i].id);
  }
  for(const s of g.scenes){const bg=g.nodes.filter(n=>n.track===0&&n.shot===s.id&&n.start===s.start&&n.duration===s.duration&&n.role==="background");if(bg.length!==1)throw new Error("Missing unique background for "+s.id);}
}
export async function verifyGraph(path:string){
  const g=json(path) as EffectGraph,base=resolve(path,"..");validateGraph(g);
  for(const n of g.nodes.filter(n=>n.kind==="media"))if(await hashFile(pathInside(base,n.asset!))!==n.assetHash)throw new Error("Graph media hash mismatch: "+n.id);
  for(const s of g.scenes.filter(s=>s.recipe))if(await hashFile(pathInside(base,s.recipe!))!==s.recipeHash)throw new Error("Graph recipe hash mismatch: "+s.id);
  return g;
}
function graphicNode(l:any,role:string,shot:string|null):GraphNode{
  return {id:l.id,kind:"graphic",role,shot,start:l.startFrame,duration:l.durationFrames,track:l.z,graphic:l};
}
export async function buildGraph(root:string,effectsPath:string,advanced:Record<string,AdvancedResult>,out:string,opts:{extractAssets:boolean;fps?:number;font?:string}){
  const j=loadJob(root),ir=loadIR(root),fx=await loadEffects(root,effectsPath),basis=draftBasis(ir,fx,opts),m=basis.manifest;
  const dir=createDir(out);mkdirSync(join(dir,"assets"));mkdirSync(join(dir,"recipes"));
  const {width,height,fps,durationFrames:frames}=m.composition,native=nativeShotIds(basis);
  const g:EffectGraph={schema:"omv.effect-graph.v2",sourceHash:j.sourceHash,irHash:await hashFile(join(root,"ir.json")),extractAssets:opts.extractAssets,
    composition:{width,height,fps,frames},scenes:[],nodes:[],limitations:["Reconstruction hypotheses, not original editor project recovery.","Exclusive base route per shot avoids duplicating foreground. Overlap ordering within unknown original composites is not recovered.","Source sprites are raster and explicitly opt-in. Procedural glow/matte internals are baked alpha media with external editable recipes.","Source audio, arbitrary transitions, depth, camera deformation, exact typography and unsupported footage are not reconstructed.","Integer FPS and rounded shot boundaries; nominal decoder times, not exact VFR PTS."]};
  if(m.scenes.length!==ir.shots.length)g.limitations.push("Some sub-frame shots collapsed at output FPS.");
  async function asset(input:string,name:string){const rel="assets/"+name,dst=join(dir,rel);copyFileSync(input,dst);return {asset:rel,assetHash:await hashFile(dst)};}
  for(const scene of m.scenes){
    const s=ir.shots.find(s=>s.id===scene.id)!;
    const base=m.layers.find((l:any)=>l.id==="bg_"+s.id);if(!base)throw new Error("Missing background");
    const a=advanced[s.id]||{},evidence:Record<string,any>={primitive:basis.report.effects.shots.find((x:any)=>x.id===s.id)||null};
    let route:Route="placeholder",reason="No supported reconstruction candidate; replacement background required.";
    const sc:GraphScene={id:s.id,start:scene.startFrame,duration:scene.durationFrames,referenceStart:s.start,referenceEnd:s.end,route,reason,evidence};
    const nodes:GraphNode[]=[];
    if(native.has(s.id)){
      route="native-primitives";reason="Measured flat-background primitive coverage gate passed.";
      for(const l of m.layers.filter((l:any)=>l.id.startsWith("fx_")&&l.sceneId===s.id))nodes.push(graphicNode(l,"primitive",s.id));
    }else{
      const candidates:Partial<Record<AdvancedMode,Awaited<ReturnType<typeof loadAdvanced>>>>={};
      for(const mode of ["layers","particles","matte"] as const){
        if(!a[mode])continue;
        const v=await loadAdvanced(root,a[mode]!,mode);
        if(v.shot.id!==s.id)throw new Error("Wrong advanced shot");
        candidates[mode]=v;
        evidence[mode]={status:v.data.status,reportHash:v.meta.analysisHash,recipeHash:v.meta.recipeHash,
          ...(mode==="layers"?{coverage:v.data.foreground_explained_fraction,staticSupport:v.data.static_pixel_support}:mode==="particles"?{peakCoverage:v.data.peak_explained_bright_fraction}:{coverageChange:v.data.coverage_change})};
        if(v.meta.recipeHash&&await hashFile(join(v.base,"recipe.json"))!==v.meta.recipeHash)throw new Error("Advanced recipe changed");
      }
      const l=candidates.layers,p=candidates.particles,k=candidates.matte;
      const duration=sc.duration/fps;
      if(opts.extractAssets&&l?.data.status==="separated-candidate"&&l.meta.sourceAssetExtraction&&l.data.plate_asset&&sc.duration<=1800){
        const prep=createDir(join(dir,"prepare-"+s.id));
        await run(findPython(),[join(ROOT,"scripts/graph_project.py"),"sprites",l.base,prep,"--width",String(width),"--height",String(height),"--fps",String(fps),"--start",String(s.start),"--end",String(s.end),"--frames",String(sc.duration)],{log:join(prep,"prepare.log"),timeout:300000});
        const plan=json(join(prep,"layers.json"));
        for(const [z,x] of plan.entries()){
          const media=await asset(pathInside(prep,x.asset),s.id+"_"+x.id+".png");
          nodes.push({id:s.id+"_"+x.id,kind:"media",role:z===0?"background":"sprite",shot:s.id,start:sc.start+x.start,duration:x.duration,track:z,...media,sourceDerived:true,blend:"normal",
            keys:Object.fromEntries(Object.entries(x.keys).map(([param,rows])=>[param,(rows as any[]).map(([f,v])=>[f+sc.start,v])]))});
        }
        route="sprites";reason="Explicitly authorized static-plate and sprite candidates; avoids duplicate rasterized OCR.";
      }else if(duration<=30&&(p?.data.status==="glow-field-candidate"||k?.data.status==="dark-matte-candidate")){
        // If both gates pass, prefer a strong explained glow field; never stack two full-frame hypotheses.
        const useGlow=p?.data.status==="glow-field-candidate"&&(k?.data.status!=="dark-matte-candidate"||p.data.peak_explained_bright_fraction>=.65);
        const selected=useGlow?p!:k!,recipe=join(selected.base,"recipe.json"),r=json(recipe),renderDir=join(dir,"generate-"+s.id);
        const settings={width,height,fps,duration};
        const result=useGlow?await renderParticles(recipe,renderDir,settings):await renderMatte(recipe,renderDir,settings);
        if(result.frames!==sc.duration)throw new Error("Procedural duration mismatch");
        sc.recipe="recipes/"+s.id+".json";copyFileSync(recipe,join(dir,sc.recipe));sc.recipeHash=await hashFile(join(dir,sc.recipe));
        base.color=validColor(r.background_color)?r.background_color:"#121212";
        nodes.push({id:s.id+(useGlow?"_glow":"_matte"),kind:"media",role:useGlow?"glow":"matte",shot:s.id,start:sc.start,duration:sc.duration,track:1,
          ...await asset(join(renderDir,useGlow?"glow.mov":"matte.mov"),s.id+(useGlow?"_glow.mov":"_matte.mov")),sourceDerived:false,blend:"normal"});
        route=useGlow?"glow":"matte";reason=useGlow?"Statistical glow approximation on generated solid.":"Relative darkening mask on neutral replacement background.";
        if(p?.data.status==="glow-field-candidate"&&k?.data.status==="dark-matte-candidate")reason+=" Both hypotheses passed; selected one to avoid double compositing.";
      }else if(l?.data.status==="separated-candidate"&&!opts.extractAssets)reason="Static sprite candidate found, but source appearance extraction not authorized.";
      else if(Object.keys(a).length===0)reason="Advanced routes not evaluated (quality, shot budget or duration restriction).";
      else if(duration>30)reason="No supported route within bounded procedural duration.";
    }
    sc.route=route;sc.reason=reason;g.scenes.push(sc);
    if(route!=="sprites")g.nodes.push(graphicNode(base,"background",s.id));
    g.nodes.push(...nodes);
  }
  // Text over generated content is editable. Source plate/sprites may already include OCR
  // pixels; do not add a duplicate cue, including a cue crossing the boundary.
  const floor=Math.max(0,...g.nodes.map(l=>l.track));
  const placed:GraphNode[]=[];
  let suppressed=0;
  for(const l of m.layers.filter((l:any)=>l.type==="text").sort((a:any,b:any)=>a.startFrame-b.startFrame)){
    const n=graphicNode(l,"text",null);
    if(g.scenes.some(s=>s.route==="sprites"&&overlap(s,n))){suppressed++;continue;}
    const z=Array.from({length:63-floor},(_,i)=>i+floor+1).find(z=>!placed.some(x=>x.track===z&&overlap(x,n)));
    if(z===undefined){suppressed++;continue;}
    n.track=z;n.graphic.z=z;placed.push(n);
  }
  g.nodes.push(...placed);
  if(suppressed)g.limitations.push(suppressed+" OCR cues suppressed due to possible baked duplicate text or track budget.");
  if(ir.sfx.length||ir.source.has_audio)g.limitations.push("Audio events remain analysis metadata only.");
  validateGraph(g);
  const path=join(dir,"effect-graph.json");writeJson(path,g);await verifyGraph(path);
  const summary={path,scenes:g.scenes.length,nodes:g.nodes.length,tracks:1+Math.max(...g.nodes.map(n=>n.track)),routes:Object.fromEntries(["native-primitives","sprites","glow","matte","placeholder"].map(r=>[r,g.scenes.filter(s=>s.route===r).length])),
    sourceDerivedNodes:g.nodes.filter(n=>n.sourceDerived).length,editableText:placed.length,limitations:g.limitations};
  writeJson(join(dir,"summary.json"),summary);return {graph:g,summary};
}
export async function exportGraph(graphPath:string,out:string,opts:{bridge?:string;render:boolean}){
  const g=await verifyGraph(graphPath),dir=createDir(out),bridge=resolve(opts.bridge||process.env.OMV_BRIDGE||join(ROOT,"../remotion-filmcraft-bridge"));
  if(!existsSync(join(bridge,"scripts/filmcraft.py")))throw new Error("FilmCraft bridge unavailable");
  await run(findPython(),[join(ROOT,"scripts/graph_project.py"),"export",graphPath,dir,"--bridge",bridge,...(opts.render?["--render"]:[])],{log:join(dir,"project.log"),timeout:30*60_000});
  const p=json(join(dir,"project-report.json"));
  if(!p.reopened||p.frames!==g.composition.frames||p.layers.length!==g.nodes.length)throw new Error("Unified export validation failed");
  return p;
}
