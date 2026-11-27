"""Measure candidate-vs-reference primitive discrepancies on even analysis samples.
Produces bounded corrections; never embeds reference pixels or uses fixture truth.
"""
import argparse,json,math
from pathlib import Path
import cv2
import numpy as np
from effect_qa import read
cv2.setNumThreads(2)

def component(frame,bg,x,y,rw,rh,box):
    x0,y0,x1,y1=box
    sub=frame[y0:y1,x0:x1]; mask=(np.max(np.abs(sub.astype(np.float32)-bg),axis=2)>=22).astype(np.uint8)
    n,l,stats,centers=cv2.connectedComponentsWithStats(mask,8)
    if n<2:return None
    target=np.array([x-x0-.5,y-y0-.5])
    i=min(range(1,n),key=lambda j:np.linalg.norm(centers[j]-target))
    sx,sy,sw,sh,area=stats[i]
    if sx==0 or sy==0 or sx+sw==sub.shape[1] or sy+sh==sub.shape[0] or area<6:return None
    if np.linalg.norm(centers[i]-target)>max(3,min(rw,rh)*.6):return None
    m=(l==i).astype(np.uint8);d=cv2.distanceTransform(m,cv2.DIST_L2,3)
    core=(d>=max(1,float(d.max())*.7))
    color=np.median(sub[core],axis=0).tolist()
    return {"area":float(area),"w":float(sw),"h":float(sh),"color":color,"x":centers[i][0]+x0+.5,"y":centers[i][1]+y0+.5}

def compute(ref,candidate,fx):
    a,b=cv2.VideoCapture(str(ref)),cv2.VideoCapture(str(candidate))
    corrections=[]
    try:
        if not a.isOpened() or not b.isOpened():raise ValueError("Unreadable video")
        for s in fx["shots"]:
            if s.get("error") or not s.get("background") or (s.get("foreground_pixel_coverage") or 0)<.7:continue
            bg=np.array([int(s["background"][i:i+2],16) for i in (5,3,1)],np.float32)
            by_frame={}
            for tr in s["tracks"]:
                for p in tr["samples"]:
                    if p["i"]%2==0:by_frame.setdefault(p["i"],[]).append((tr,p))
            observations={}
            for idx,rows in sorted(by_frame.items()):
                t=s["sampling"]["frame_indices"][idx]/s["sampling"]["fps"]
                r=read(a,t)
                if r is None:continue
                c=read(b,t,r.shape[:2])
                if c is None:continue
                h,w=r.shape[:2]
                for tr,p in rows:
                    x,y,rw,rh=p["x"]*w,p["y"]*h,p["w"]*w,p["h"]*h
                    pad=max(5,.35*max(rw,rh))
                    box=(max(0,math.floor(x-rw/2-pad)),max(0,math.floor(y-rh/2-pad)),
                         min(w,math.ceil(x+rw/2+pad)),min(h,math.ceil(y+rh/2+pad)))
                    # Reject crops containing another tracked object.
                    if any(t2["id"]!=tr["id"] and p2["x"]*w+p2["w"]*w/2>box[0] and p2["x"]*w-p2["w"]*w/2<box[2] and p2["y"]*h+p2["h"]*h/2>box[1] and p2["y"]*h-p2["h"]*h/2<box[3] for t2,p2 in rows):continue
                    m1=component(r,bg,x,y,rw,rh,box);m2=component(c,bg,x,y,rw,rh,box)
                    if not m1 or not m2:continue
                    ratio=math.sqrt(m1["area"]/m2["area"])
                    if not .5<ratio<1.8:continue
                    d={"ratio":ratio,"x":m1["x"]-m2["x"],"y":m1["y"]-m2["y"]}
                    if p["opacity"]>=.92:d["color"]=(np.array(m1["color"])-np.array(m2["color"])).tolist()
                    observations.setdefault(tr["id"],[]).append(d)
            for tr in s["tracks"]:
                obs=observations.get(tr["id"],[])
                if len(obs)<4:continue
                ratio=float(np.median([o["ratio"] for o in obs]))
                # Damp size correction and do not overfit codec halos.
                size=float(np.clip(ratio**.85,.76,1.18))
                colors=[o["color"] for o in obs if "color" in o]
                color=np.clip(np.median(colors,axis=0)*.7,-18,18)[::-1].tolist() if len(colors)>=4 else [0,0,0]
                corrections.append({"layer":"fx_"+s["id"]+"_"+tr["id"],"samples":len(obs),"sizeMultiplier":size,
                    "deltaRgb":[float(v) for v in color],"medianAreaRatio":ratio**2,
                    "note":"Training-only component area/color bias; bounded compensation, not original source parameters."})
    finally:a.release();b.release()
    return {"schema":"omv.calibration.v1","corrections":corrections}
if __name__=="__main__":
    p=argparse.ArgumentParser();p.add_argument("reference");p.add_argument("candidate");p.add_argument("effects",type=Path);p.add_argument("output",type=Path);a=p.parse_args()
    a.output.write_text(json.dumps(compute(a.reference,a.candidate,json.loads(a.effects.read_text())),indent=2))

