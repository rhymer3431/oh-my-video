"""Foreground-aware QA on verified flat-background shots; no score for unsupported shots."""
import argparse,json,math
from pathlib import Path
import cv2
import numpy as np
from vision import ssim

cv2.setNumThreads(2)

def read(cap,t,shape=None):
    fps=cap.get(cv2.CAP_PROP_FPS)
    idx=round(t*fps)
    if not cap.set(cv2.CAP_PROP_POS_FRAMES,idx): return None
    ok,frame=cap.read()
    if not ok:return None
    if shape is not None and frame.shape[:2]!=shape:
        if abs(frame.shape[1]/frame.shape[0]-shape[1]/shape[0])>.015:return None
        frame=cv2.resize(frame,(shape[1],shape[0]),interpolation=cv2.INTER_AREA)
    return frame

def compare(ref,candidate,fx,max_samples=120,split="all"):
    a,b=cv2.VideoCapture(str(ref)),cv2.VideoCapture(str(candidate))
    reports=[]
    try:
        if not a.isOpened() or not b.isOpened():raise ValueError("Unreadable input")
        for s in fx["shots"]:
            if s.get("error") or not s.get("background") or (s.get("foreground_pixel_coverage") or 0)<.7:
                reports.append({"id":s["id"],"status":"unsupported-reference","samples":0});continue
            bg=np.array([int(s["background"][i:i+2],16) for i in (5,3,1)],np.float32)
            fps=s["sampling"]["fps"];ids=s["sampling"]["frame_indices"]
            selected=np.unique(np.rint(np.linspace(0,len(ids)-1,min(len(ids),max_samples))).astype(int))
            if split=="holdout":selected=selected[selected%2==1]
            if len(selected)==0:
                reports.append({"id":s["id"],"status":"no-valid-frames","samples":0});continue
            rows=[]
            for k in selected:
                t=ids[k]/fps
                r=read(a,t)
                if r is None:continue
                c=read(b,t,r.shape[:2])
                if c is None:continue
                rmask=np.max(np.abs(r.astype(np.float32)-bg),axis=2)>=22
                cmask=np.max(np.abs(c.astype(np.float32)-bg),axis=2)>=22
                inter=rmask&cmask;union=rmask|cmask
                # Report foreground rather than allowing a dark empty frame to get a high score.
                if not union.any():continue
                diff=cv2.absdiff(r,c).astype(np.float32)/255
                rows.append({"t":round(t,6),"foreground_iou":float(inter.sum()/union.sum()),
                             "foreground_recall":float(inter.sum()/max(1,rmask.sum())),
                             "foreground_precision":float(inter.sum()/max(1,cmask.sum())),
                             "foreground_mae":float(diff[union].mean()),
                             "ssim":ssim(cv2.cvtColor(r,cv2.COLOR_BGR2GRAY),cv2.cvtColor(c,cv2.COLOR_BGR2GRAY))})
            keys=["foreground_iou","foreground_recall","foreground_precision","foreground_mae","ssim"]
            reports.append({"id":s["id"],"status":"measured" if rows else "no-valid-frames","samples":len(rows),
                            "sample_coverage":len(rows)/len(selected),
                            **{key:float(np.mean([r[key] for r in rows])) if rows else None for key in keys},"frames":rows})
    finally:a.release();b.release()
    measured=[s for s in reports if s["status"]=="measured"]
    result={"schema":"omv.effects-qa.v1","scope":"Flat-background foreground geometry and pixel agreement at nominal frame times; not semantic style fidelity.",
            "shots":reports,"measured_shots":len(measured),"total_shots":len(reports)}
    for key in ["foreground_iou","foreground_recall","foreground_precision","foreground_mae","ssim"]:
        result[key]=float(np.mean([s[key] for s in measured])) if measured else None
    return result

if __name__=="__main__":
    p=argparse.ArgumentParser();p.add_argument("reference");p.add_argument("candidate");p.add_argument("effects",type=Path);p.add_argument("out",type=Path)
    p.add_argument("--max-samples",type=int,default=120);p.add_argument("--split",choices=["all","holdout"],default="all");a=p.parse_args()
    if not 8<=a.max_samples<=240:raise ValueError("max samples out of range")
    a.out.write_text(json.dumps(compare(a.reference,a.candidate,json.loads(a.effects.read_text()),a.max_samples,a.split),indent=2))

