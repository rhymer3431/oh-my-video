"""Native media-track export for v0.3. Uses documented FilmCraft MCP commands.

Sprite assets are static full-canvas transparent PNGs with native Motion
keyframes; glow is a generated alpha movie on its own track. No upstream edits.
"""
import argparse,json,math,sys,subprocess,shutil
from pathlib import Path
import cv2
import numpy as np

TICKS=254016000000
def tick(f,fps):return round(f*TICKS/fps)
def rt(v,fps):return {"OTIO_SCHEMA":"RationalTime.1","value":v,"rate":fps}
def tr(start,duration,fps):return {"OTIO_SCHEMA":"TimeRange.1","start_time":rt(start,fps),"duration":rt(duration,fps)}
def gap(n,fps):return {"OTIO_SCHEMA":"Gap.1","name":"","metadata":{},"source_range":tr(0,n,fps),"effects":[],"markers":[],"enabled":True}
def clip(l,fps):return {"OTIO_SCHEMA":"Clip.2","name":l["id"],"source_range":tr(0,l["duration"],fps),"effects":[],"markers":[],"enabled":True,
    "media_references":{"DEFAULT_MEDIA":{"OTIO_SCHEMA":"ExternalReference.1","name":l["id"],"target_url":l["asset"],"available_range":tr(0,l["duration"],fps),"available_image_bounds":None,"metadata":{}}},
    "active_media_reference_key":"DEFAULT_MEDIA","metadata":{}}
def timeline(layers,w,h,fps,n):
    tracks=[]
    for i,l in enumerate(layers):
        children=[]
        if l["start"]>0:children.append(gap(l["start"],fps))
        children.append(clip(l,fps))
        end=l["start"]+l["duration"]
        if end<n:children.append(gap(n-end,fps))
        tracks.append({"OTIO_SCHEMA":"Track.1","name":f"V{i+1}","kind":"Video","source_range":None,"effects":[],"markers":[],"enabled":True,"children":children,"metadata":{}})
    # Include an empty audio track (the headless importer expects one).
    tracks.append({"OTIO_SCHEMA":"Track.1","name":"A1","kind":"Audio","source_range":None,"effects":[],"markers":[],"enabled":True,"children":[gap(n,fps)],"metadata":{}})
    return {"OTIO_SCHEMA":"Timeline.1","name":"OMV Layer Reconstruction","global_start_time":rt(0,fps),
            "metadata":{"bridge":{"width":w,"height":h}},"tracks":{"OTIO_SCHEMA":"Stack.1","name":"tracks","source_range":None,"effects":[],"markers":[],"enabled":True,"children":tracks,"metadata":{}}}
def dump(p,d):p.write_text(json.dumps(d,indent=2,ensure_ascii=False))
def safe_asset(root,name):
    if not isinstance(name,str) or Path(name).name!=name:raise ValueError("Unsafe asset")
    p=(root/name).resolve()
    if p.parent!=root.resolve() or not p.is_file():raise ValueError("Missing asset "+name)
    return p
def compress(rows,tol):
    """Preserve every observed sample within a scalar/vector interpolation tolerance."""
    if len(rows)<=2:return rows
    keep={0,len(rows)-1};stack=[(0,len(rows)-1)]
    while stack:
        i,j=stack.pop()
        if j-i<2:continue
        a,b=np.array(rows[i][1]),np.array(rows[j][1])
        errors=[float(np.max(np.abs(np.array(rows[k][1])-(a+(b-a)*(rows[k][0]-rows[i][0])/(rows[j][0]-rows[i][0]))))) for k in range(i+1,j)]
        k=i+1+int(np.argmax(errors))
        if max(errors)>tol:keep.add(k);stack.extend([(i,k),(k,j)])
    return [rows[i] for i in sorted(keep)]
def prepare_sprites(analysis,out,fps,start,end):
    a=json.loads((analysis/"analysis.json").read_text())
    if a["status"]!="separated-candidate" or not a.get("plate_asset"):raise ValueError("Accepted extraction with --extract-assets required")
    w,h=a["width"],a["height"];n=round((end-start)*fps)
    if n<1 or n>1800 or not 64<=w<=1920 or not 64<=h<=1080:raise ValueError("Unsupported shot dimensions/time")
    assets=out/"assets";assets.mkdir()
    plate=cv2.imread(str(safe_asset(analysis,a["plate_asset"])))
    if plate is None or plate.shape[:2]!=(h,w):raise ValueError("Plate dimensions invalid")
    shutil.copyfile(safe_asset(analysis,a["plate_asset"]),assets/"plate.png")
    layers=[{"id":"clean_plate","start":0,"duration":n,"asset":"assets/plate.png","keys":{},"kind":"estimated-static-plate"}]
    for t in a["tracks"]:
        if not t["asset"]:continue
        sprite=cv2.imread(str(safe_asset(analysis,t["asset"])),cv2.IMREAD_UNCHANGED)
        if sprite is None or sprite.ndim!=3 or sprite.shape[2]!=4:raise ValueError("Invalid sprite")
        sh,sw=sprite.shape[:2];canvas=np.zeros((h,w,4),np.uint8)
        if sw>w or sh>h:raise ValueError("Sprite larger than canvas")
        x0,y0=(w-sw)//2,(h-sh)//2;canvas[y0:y0+sh,x0:x0+sw]=sprite
        dx=x0+sw/2-w/2;dy=y0+sh/2-h/2
        name=t["id"]+".png";cv2.imwrite(str(assets/name),canvas)
        by_frame={}
        for p in t["samples"]:
            f=round((p["t"]-start)*fps)
            if 0<=f<n:
                sx=p["w"]*w/sw;sy=p["h"]*h/sh
                by_frame[f]={"position":[p["x"]*w-dx*sx,p["y"]*h-dy*sy],"scale":100*sy,"scale_width":100*sx}
        frames=sorted(by_frame)
        if len(frames)<3:continue
        lo,hi=frames[0],frames[-1];keys={}
        for param,tol in [("position",.45),("scale",.15),("scale_width",.15)]:
            vals=[(f,by_frame[f][param]) for f in frames]
            keys[param]=compress(vals,tol)
        layers.append({"id":t["id"],"start":lo,"duration":hi-lo+1,"asset":"assets/"+name,"keys":keys,"kind":"source-derived-alpha-sprite"})
    if len(layers)<2:raise ValueError("No exportable sprites")
    return layers,w,h,n

def prepare_glow(render,out,recipe,w,h,fps,n,blend):
    assets=out/"assets";assets.mkdir()
    bg=tuple(int(recipe["background_color"][i:i+2],16) for i in (5,3,1))
    img=np.empty((h,w,3),np.uint8);img[:]=bg
    cv2.imwrite(str(assets/"plate.png"),img)
    shutil.copyfile(safe_asset(render,"glow.mov"),assets/"glow.mov")
    dump(out/"recipe.json",recipe)
    return [{"id":"background","start":0,"duration":n,"asset":"assets/plate.png","keys":{},"kind":"generated-solid"},
            {"id":"procedural_glow","start":0,"duration":n,"asset":"assets/glow.mov","keys":{},"kind":"generated-alpha-media","blend":blend}]

def prepare_matte(render,out,recipe,w,h,fps,n):
    assets=out/"assets";assets.mkdir()
    bg=safe_asset(render,"background.png")
    img=cv2.imread(str(bg))
    if img is None or img.shape[:2]!=(h,w):raise ValueError("Invalid matte background")
    shutil.copyfile(bg,assets/"plate.png")
    shutil.copyfile(safe_asset(render,"matte.mov"),assets/"matte.mov")
    dump(out/"recipe.json",recipe)
    return [{"id":"background","start":0,"duration":n,"asset":"assets/plate.png","keys":{},"kind":"preview-or-user-background"},
            {"id":"procedural_ink_matte","start":0,"duration":n,"asset":"assets/matte.mov","keys":{},"kind":"generated-alpha-media","blend":"normal"}]

def export_project(layers,w,h,fps,n,out,bridge,render):
    sys.path.insert(0,str(bridge/"scripts"))
    from mcp_client import Client,DEFAULT_CLI
    project=out/"layers.fcproj";otio=out/"timeline.otio"
    dump(otio,timeline(layers,w,h,fps,n));dump(out/"layer-plan.json",{"width":w,"height":h,"fps":fps,"frames":n,"layers":layers})
    def flatten(seq):return {x["name"]:(z,x) for z,trk in enumerate(seq["video"]) for x in trk["items"]}
    with Client(log=out/"filmcraft-mcp.log") as c:
        c.command("file.newProject",{"name":"OMV v0.3 layers"})
        result=c.command("file.import",{"paths":[str(otio)]})
        if result.get("errors") or len(result.get("sequences",[]))!=1:raise RuntimeError(str(result))
        c.command("sequence.open",{"item":result["sequences"][0]})
        c.command("sequence.settings",{"width":w,"height":h,"fps":fps})
        seq=c.command("sequence.inspect");initial=flatten(seq)
        records=[]
        for z,l in enumerate(layers):
            if l["id"] not in initial:raise RuntimeError("Missing imported layer "+l["id"])
            actual_z,actual=initial[l["id"]];cid=actual["clip"]
            if actual_z!=z or round(actual["start"]*fps/TICKS)!=l["start"] or round(actual["duration"]*fps/TICKS)!=l["duration"]:raise RuntimeError("Media timing mismatch")
            key_count=0
            # OTIO importer initially creates a 1920x1080 sequence. Changing
            # settings does not recenter existing clips; set actual geometry.
            c.command("effects.setParam",{"clip":cid,"effect":"motion","param":"position","value":[w/2,h/2]})
            if l.get("blend"):
                blend={"normal":"Normal","screen":"Screen","add":"Linear Dodge (Add)"}[l["blend"]]
                c.command("effects.setParam",{"clip":cid,"effect":"opacity","param":"blend","value":blend})
            if l["keys"]:
                c.command("effects.setParam",{"clip":cid,"effect":"motion","param":"uniform_scale","value":False})
                for param,keys in l["keys"].items():
                    first=keys[0][1]
                    c.command("effects.setParam",{"clip":cid,"effect":"motion","param":param,"value":first})
                    if len(keys)<2 or all(np.max(np.abs(np.array(v)-np.array(first)))<.001 for _,v in keys):continue
                    for f,value in keys:
                        c.command("effects.setParam",{"clip":cid,"effect":"motion","param":param,"value":value,"keyframe":True,"time":tick(f,fps)})
                        key_count+=1
            records.append({"id":l["id"],"clip":cid,"kind":l["kind"],"keyframes_written":key_count,"track":z,"blend":l.get("blend","normal")})
        final=c.command("sequence.inspect");dump(out/"sequence-inspect.json",final)
        if final["durationFrames"]!=n or len(flatten(final))!=len(layers):raise RuntimeError("Sequence validation failed")
        c.command("file.saveAs",{"path":str(project)})
        if not project.is_file():raise RuntimeError("Missing project")
        if render:
            movie=out/"filmcraft.mp4";r=c.command("file.exportMedia",{"path":str(movie),"format":"h264","range":"entire","quality":95,"audio":False,"wait":True},timeout=900)
            dump(out/"export-result.json",r)
            if not movie.is_file() or r.get("offlineMedia"):raise RuntimeError("Export failed")
    reopened=json.loads(subprocess.run([str(DEFAULT_CLI),"--project",str(project),"inspect","sequence"],check=True,capture_output=True,text=True,timeout=90).stdout)
    dump(out/"reopened-sequence.json",reopened)
    if reopened["durationFrames"]!=n or len(flatten(reopened))!=len(layers):raise RuntimeError("Reopen mismatch")
    for l in records:
        actual=flatten(reopened)[l["id"]][1]
        motion=next(x for x in actual["effects"] if x["effect"]=="motion")
        observed=sum(p["keyframes"] for p in motion["params"].values())
        if observed!=l["keyframes_written"]:raise RuntimeError("Native motion keyframe readback mismatch")
        l["keyframes_reopened"]=observed
        blend=next(x for x in actual["effects"] if x["effect"]=="opacity")["params"]["blend"]["value"]
        if blend!={"normal":"Choice(0)","screen":"Choice(8)","add":"Choice(10)"}[l["blend"]]:raise RuntimeError("Blend readback mismatch")
    report={"status":"exported" if render else "saved","project":str(project),"frames":n,"size":[w,h],"fps":fps,"layers":records,
            "reopened":True,"note":"Media tracks are editable; alpha sprite pixels and procedural glow pixels are baked. Native sprite motion keyframes are written via FilmCraft Motion; original authoring layers are not recovered."}
    dump(out/"project-report.json",report);print(json.dumps(report))

def main():
    p=argparse.ArgumentParser();p.add_argument("mode",choices=["sprites","glow","matte"]);p.add_argument("input",type=Path);p.add_argument("out",type=Path);p.add_argument("--bridge",type=Path,required=True)
    p.add_argument("--fps",type=int,required=True);p.add_argument("--start",type=float,default=0);p.add_argument("--end",type=float,required=True);p.add_argument("--recipe",type=Path);p.add_argument("--width",type=int);p.add_argument("--height",type=int);p.add_argument("--blend",choices=["normal","screen","add"],default="normal");p.add_argument("--render",action="store_true");a=p.parse_args()
    if not 1<=a.fps<=60:raise ValueError("Invalid FPS")
    if a.mode=="sprites":layers,w,h,n=prepare_sprites(a.input,a.out,a.fps,a.start,a.end)
    else:
        w,h,n=a.width,a.height,round((a.end-a.start)*a.fps)
        if not w or not h or not 1<=n<=1800:raise ValueError("Invalid glow project")
        recipe=json.loads(a.recipe.read_text())
        layers=prepare_glow(a.input,a.out,recipe,w,h,a.fps,n,a.blend) if a.mode=="glow" else prepare_matte(a.input,a.out,recipe,w,h,a.fps,n)
    export_project(layers,w,h,a.fps,n,a.out,a.bridge.resolve(),a.render)
if __name__=="__main__":main()

