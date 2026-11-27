"""Unified FilmCraft timeline exporter: native graphics plus independent alpha media.
Reuses the locally installed bridge's documented graphic and MCP interfaces.
Never writes upstream projects or source videos.
"""
import argparse,json,math,os,shutil,subprocess,sys
from pathlib import Path
from collections import Counter
import cv2
import numpy as np
from layer_project import prepare_sprites,compress,rt,tr,gap,clip,tick,dump,TICKS

def prepare(analysis,out,w,h,fps,start,end,n):
    layers,aw,ah,original_n=prepare_sprites(analysis,out,fps,start,end)
    if abs(original_n-n)>2:raise ValueError("Shot quantization differs by more than two frames")
    for x in layers:
        p=out/x["asset"]
        img=cv2.imread(str(p),cv2.IMREAD_UNCHANGED)
        if img is None:raise ValueError("Missing prepared asset")
        if (aw,ah)!=(w,h):
            if not cv2.imwrite(str(p),cv2.resize(img,(w,h),interpolation=cv2.INTER_LINEAR)):raise RuntimeError("Cannot write resized asset")
        if x["id"]=="clean_plate":x["duration"]=n
        else:
            x["duration"]=min(x["duration"],n-x["start"])
            for k,rows in x["keys"].items():
                x["keys"][k]=[[f,[v[0]*w/aw,v[1]*h/ah] if k=="position" else v] for f,v in rows if f<n]
            x["keys"]={k:rows for k,rows in x["keys"].items() if rows}
    layers=[x for x in layers if x["duration"]>0]
    if len(layers)<2:raise ValueError("No sprite survives quantization")
    dump(out/"layers.json",layers)

def timeline(g):
    c=g["composition"];fps=c["fps"];n=c["frames"];tracks=[]
    for z in range(1+max(x["track"] for x in g["nodes"])):
        children=[];pos=0
        for x in sorted((x for x in g["nodes"] if x["track"]==z and x["kind"]=="media"),key=lambda x:x["start"]):
            if x["start"]<pos:raise ValueError("Overlapping media")
            if x["start"]>pos:children.append(gap(x["start"]-pos,fps))
            children.append(clip(x,fps));pos=x["start"]+x["duration"]
        if pos<n:children.append(gap(n-pos,fps))
        tracks.append({"OTIO_SCHEMA":"Track.1","name":f"V{z+1}","kind":"Video","source_range":None,"effects":[],"markers":[],"enabled":True,"children":children,"metadata":{}})
    tracks.append({"OTIO_SCHEMA":"Track.1","name":"A1","kind":"Audio","source_range":None,"effects":[],"markers":[],"enabled":True,"children":[gap(n,fps)],"metadata":{}})
    return {"OTIO_SCHEMA":"Timeline.1","name":"OMV unified reconstruction","global_start_time":rt(0,fps),
            "metadata":{"bridge":{"width":c["width"],"height":c["height"]}},
            "tracks":{"OTIO_SCHEMA":"Stack.1","name":"tracks","source_range":None,"effects":[],"markers":[],"enabled":True,"children":tracks,"metadata":{}}}

def native_keys(l):
    # The OMV compiler emits linear animation only. Combine independent x/y
    # channels without dropping extrema. Key times are local to the graphic.
    t=l["transform"];n=l["durationFrames"]
    channels={a["property"]:a for a in l["animations"]}
    if any(a["interpolation"]!="linear" for a in channels.values()):raise ValueError("Unknown interpolation")
    def values(name,default):
        a=channels.get(name)
        if not a:return np.full(n,default,dtype=float)
        keys=a["keyframes"]
        return np.interp(np.arange(n),[k["frame"] for k in keys],[k["value"] for k in keys])
    out={}
    if "position.x" in channels or "position.y" in channels:
        vs=np.stack([values("position.x",t["position"][0]),values("position.y",t["position"][1])],axis=1)
        rows=[(i,v.tolist()) for i,v in enumerate(vs)]
        out["position"]=[{"frame":f,"value":v} for f,v in compress(rows,.35)]
    for param,name,default,mult,tol in [
        ("scale","scale.y",t["scale"][1],100,.05),("scale_width","scale.x",t["scale"][0],100,.05),
        ("rotation","rotation",t["rotation"],1,.05),("opacity","opacity",t["opacity"],100,.1)]:
        if name in channels:
            out[param]=[{"frame":f,"value":v} for f,v in compress(list(enumerate((values(name,default)*mult).tolist())),tol)]
    return out

def export(graph,out,bridge,render):
    sys.path.insert(0,str(bridge/"scripts"))
    from mcp_client import Client,DEFAULT_CLI
    from filmcraft import graphic
    g=json.loads(graph.read_text())
    c=g["composition"];w,h,fps,n=c["width"],c["height"],c["fps"],c["frames"]
    (out/"assets").mkdir()
    (out/"recipes").mkdir()
    for x in g["nodes"]:
        if x["kind"]!="media":continue
        p=(graph.parent/x["asset"]).resolve()
        if p.parent!=(graph.parent/"assets").resolve():raise ValueError("Unsafe media")
        shutil.copyfile(p,out/x["asset"])
    for s in g["scenes"]:
        if s.get("recipe"):
            p=(graph.parent/s["recipe"]).resolve()
            if p.parent!=(graph.parent/"recipes").resolve():raise ValueError("Unsafe recipe")
            shutil.copyfile(p,out/s["recipe"])
    shutil.copyfile(graph,out/"effect-graph.json")
    otio=out/"timeline.otio";dump(otio,timeline(g))
    project=out/"reconstruction.fcproj";movie=out/"filmcraft.mp4"
    cli=os.environ.get("FILMCRAFT_CLI",str(DEFAULT_CLI))
    def flatten(seq):
        a=[(i,x) for i,t in enumerate(seq["video"]) for x in t["items"]]
        if len({x["name"] for _,x in a})!=len(a):raise RuntimeError("Duplicate sequence clip names")
        return {x["name"]:(i,x) for i,x in a}
    def check(seq,records):
        if seq["durationFrames"]!=n:raise RuntimeError("Sequence duration mismatch")
        settings=seq["settings"]
        if settings["width"]!=w or settings["height"]!=h or settings["frame_rate"]["num"]/settings["frame_rate"]["den"]!=fps:raise RuntimeError("Sequence dimensions mismatch")
        actual=flatten(seq)
        if len(actual)!=len(records):raise RuntimeError("Extra/missing clips")
        for r in records:
            z,x=actual[r["id"]]
            if z!=r["track"] or round(x["start"]*fps/TICKS)!=r["start"] or round(x["duration"]*fps/TICKS)!=r["duration"]:raise RuntimeError("Clip timing/track mismatch: "+r["id"])
            effect=next(e for e in x["effects"] if e["effect"]==r["effect"])
            counts={k:p["keyframes"] for k,p in effect["params"].items() if p["keyframes"]}
            if counts!=r["keys"]:raise RuntimeError("Keyframe readback mismatch: "+r["id"]+" "+str(counts)+" vs "+str(r["keys"]))
            if r["kind"]=="media":
                b=next(e for e in x["effects"] if e["effect"]=="opacity")["params"]["blend"]["value"]
                if b!={"normal":"Choice(0)","screen":"Choice(8)","add":"Choice(10)"}[r["blend"]]:raise RuntimeError("Blend mismatch")
        return True
    records=[]
    with Client(cli,log=out/"filmcraft-mcp.log") as client:
        client.command("file.newProject",{"name":"OMV Unified Reconstruction"})
        r=client.command("file.import",{"paths":[str(otio)]})
        if r.get("errors") or len(r.get("sequences",[]))!=1:raise RuntimeError("OTIO import failed: "+str(r))
        client.command("sequence.open",{"item":r["sequences"][0]})
        client.command("sequence.settings",{"width":w,"height":h,"fps":fps})
        initial=flatten(client.command("sequence.inspect"))
        for x in sorted(g["nodes"],key=lambda x:(x["track"],x["start"],x["id"])):
            keys={};blend=x.get("blend","normal")
            if x["kind"]=="graphic":
                l=x["graphic"];p={"nativeKeyframes":native_keys(l)}
                cid,idx,keys,detail=graphic(client,l,p,fps)
                effect="graphic_text" if l["type"]=="text" else "graphic_shape"
            else:
                z,item=initial[x["id"]];cid=item["clip"];effect="motion"
                client.command("effects.setParam",{"clip":cid,"effect":"motion","param":"position","value":[w/2,h/2]})
                client.command("effects.setParam",{"clip":cid,"effect":"opacity","param":"blend","value":{"normal":"Normal","screen":"Screen","add":"Linear Dodge (Add)"}[blend]})
                if x.get("keys"):
                    client.command("effects.setParam",{"clip":cid,"effect":"motion","param":"uniform_scale","value":False})
                    for name,rows in x["keys"].items():
                        first=rows[0][1]
                        client.command("effects.setParam",{"clip":cid,"effect":"motion","param":name,"value":first})
                        if len(rows)<2 or all(np.max(np.abs(np.array(v)-np.array(first)))<.001 for _,v in rows):continue
                        for f,v in rows:client.command("effects.setParam",{"clip":cid,"effect":"motion","param":name,"value":v,"keyframe":True,"time":tick(f,fps)})
                        keys[name]=len(rows)
            records.append({"id":x["id"],"role":x["role"],"kind":x["kind"],"track":x["track"],"start":x["start"],"duration":x["duration"],"clip":cid,"effect":effect,"keys":keys,"blend":blend})
        seq=client.command("sequence.inspect");check(seq,records);dump(out/"sequence-inspect.json",seq)
        status=client.command("media.status");dump(out/"media-status.json",status)
        if any(x.get("status")!="online" for x in status):raise RuntimeError("Offline media")
        client.command("file.saveAs",{"path":str(project)})
        if not project.is_file():raise RuntimeError("Project not saved")
        if render:
            r=client.command("file.exportMedia",{"path":str(movie),"format":"h264","range":"entire","quality":95,"audio":False,"wait":True},timeout=900)
            dump(out/"export-result.json",r)
            if not movie.is_file() or r.get("offlineMedia"):raise RuntimeError("Render failed")
    reopened=json.loads(subprocess.run([str(cli),"--project",str(project),"inspect","sequence"],check=True,capture_output=True,text=True,timeout=90).stdout)
    check(reopened,records);dump(out/"reopened-sequence.json",reopened)
    report={"status":"exported" if render else "saved","project":str(project),"video":str(movie) if render else None,"frames":n,"fps":fps,"size":[w,h],"reopened":True,
            "layers":records,"counts":dict(Counter(r["kind"] for r in records)),"nativeKeyframes":sum(sum(r["keys"].values()) for r in records),
            "limitations":g["limitations"]}
    dump(out/"project-report.json",report);print(json.dumps(report))

def main():
    p=argparse.ArgumentParser();sp=p.add_subparsers(dest="mode",required=True)
    a=sp.add_parser("sprites");a.add_argument("analysis",type=Path);a.add_argument("out",type=Path)
    for k in ("width","height","fps","frames"):a.add_argument("--"+k,type=int,required=True)
    a.add_argument("--start",type=float,required=True);a.add_argument("--end",type=float,required=True)
    a=sp.add_parser("export");a.add_argument("graph",type=Path);a.add_argument("out",type=Path);a.add_argument("--bridge",type=Path,required=True);a.add_argument("--render",action="store_true")
    args=p.parse_args()
    if args.mode=="sprites":prepare(args.analysis,args.out,args.width,args.height,args.fps,args.start,args.end,args.frames)
    else:export(args.graph.resolve(),args.out.resolve(),args.bridge.resolve(),args.render)
if __name__=="__main__":main()
