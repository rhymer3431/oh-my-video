"""Effect-specific QA over an actual full-timeline FilmCraft render.
Separate geometry, statistical style and mask coverage measurements; no invented
global quality score. Does not compare different-content videos semantically.
"""
import argparse,json,math
from pathlib import Path
import cv2
import numpy as np
from vision import compare,ssim
from effects import sample
from effect_qa import compare as primitive_compare,read
from layer_field import glow_metrics,residual
cv2.setNumThreads(2)

def main():
    p=argparse.ArgumentParser()
    for k in ("reference","candidate","graph","ir","effects","out"):p.add_argument(k,type=Path)
    a=p.parse_args()
    g=json.loads(a.graph.read_text());ir=json.loads(a.ir.read_text());fx=json.loads(a.effects.read_text())
    c=g["composition"];fps=c["fps"]
    pixels=compare(a.reference,a.candidate,ir,5)
    primitive={**fx,"shots":[s for s in fx["shots"] if any(x["id"]==s["id"] and x["route"]=="native-primitives" for x in g["scenes"])]}
    pp=primitive_compare(a.reference,a.candidate,primitive,120) if primitive["shots"] else {"shots":[]}
    byid={s["id"]:s for s in pp["shots"]}
    results=[]
    ref,can=cv2.VideoCapture(str(a.reference)),cv2.VideoCapture(str(a.candidate))
    try:
        for s in g["scenes"]:
            r={"id":s["id"],"route":s["route"],"status":"unsupported"}
            start,end=s["referenceStart"],s["referenceEnd"]
            cs,ce=s["start"]/fps,(s["start"]+s["duration"])/fps
            if s["route"]=="native-primitives":
                r.update({k:v for k,v in byid.get(s["id"],{}).items() if k!="frames"})
            elif s["route"]=="sprites":
                plate_node=next(x for x in g["nodes"] if x["shot"]==s["id"] and x["role"]=="background")
                plate=cv2.imread(str(a.graph.parent/plate_node["asset"]))
                if plate is None:raise RuntimeError("Missing plate for QA")
                h,w=plate.shape[:2];rows=[]
                n=min(120,s["duration"])
                for u in np.linspace(0,1,n,endpoint=False):
                    x=read(ref,start+(end-start)*float(u),(h,w));y=read(can,cs+(ce-cs)*float(u),(h,w))
                    if x is None or y is None:continue
                    rm=residual(x,plate)>23;cm=residual(y,plate)>23
                    if (rm|cm).any():rows.append((float((rm&cm).sum()/(rm|cm).sum()),float(np.abs(x.astype(float)-y).mean()/255)))
                if rows:r.update(status="measured",samples=len(rows),sample_coverage=len(rows)/n,foreground_iou=float(np.mean([x[0] for x in rows])),mae=float(np.mean([x[1] for x in rows])))
                r["scope"]="Foreground relative to estimated plate, not segmentation ground truth."
            elif s["route"]=="glow":
                x,t,_=sample(a.reference,start,end,24,120);y,u,_=sample(a.candidate,cs,ce,24,120)
                m,q=glow_metrics(x,t),glow_metrics(y,u)
                r.update(referenceStatus=m["status"],candidateStatus=q["status"],referenceCount=m["median_detected_count"],candidateCount=q["median_detected_count"])
                if m["status"]==q["status"]=="glow-field-candidate":
                    r.update(status="measured",relative_count_error=abs(m["median_detected_count"]-q["median_detected_count"])/max(1,m["median_detected_count"]),
                        relative_sigma_error=abs(m["sigma_quantiles_normalized"][1]-q["sigma_quantiles_normalized"][1])/max(.00001,m["sigma_quantiles_normalized"][1]),
                        drift_l2_canvas_per_s=float(np.linalg.norm(np.array(m["drift_canvas_per_s"])-q["drift_canvas_per_s"])))
                r["scope"]="Detected visible glow statistics, not original trajectories or pixel fidelity."
            elif s["route"]=="matte":
                recipe=json.loads((a.graph.parent/s["recipe"]).read_text());curve=np.array(recipe["coverage_curve"])
                bg=np.uint8([[[int(recipe["background_color"][i:i+2],16) for i in (5,3,1)]]])
                luma=float(cv2.cvtColor(bg,cv2.COLOR_BGR2GRAY)[0,0]);errors=[]
                indexes=np.unique(np.rint(np.linspace(0,s["duration"]-1,min(120,s["duration"]))).astype(int))
                for i in indexes:
                    f=read(can,(s["start"]+int(i))/fps)
                    if f is None:continue
                    u=int(i)/max(1,s["duration"]-1)
                    want=float(np.interp(u,curve[:,0],curve[:,1]))
                    got=float(np.mean(cv2.cvtColor(f,cv2.COLOR_BGR2GRAY)<luma*.5))
                    errors.append(abs(want-got))
                if errors:r.update(status="measured",samples=len(errors),sample_coverage=len(errors)/len(indexes),coverage_mae=float(np.mean(errors)))
                r["scope"]="Relative dark coverage versus recipe on a generated background; text and other overlays can confound it. Not recovered alpha."
            else:r["reason"]=s["reason"]
            results.append(r)
    finally:ref.release();can.release()
    gate=pixels["coverage"]==1 and pixels["duration_error_s"]<=max(.1,1/fps) and all(s["mean_ssim"] is not None and s["mean_ssim"]>=.92 for s in pixels["shots"])
    summary={"pixelGate":gate,"sampledSSIM":pixels["mean_ssim"],"sampledMAE":pixels["mean_mae"],"pixelSampleCoverage":pixels["coverage"],
             "durationErrorS":pixels["duration_error_s"],"routeMeasured":sum(r["status"]=="measured" for r in results),"routeTotal":len(results),
             "note":"Separate route metrics are not directly comparable. No audio, semantic similarity, or frame-perfect certification."}
    a.out.write_text(json.dumps({"schema":"omv.graph-qa.v1","summary":summary,"pixel":pixels,"routes":results},indent=2))
if __name__=="__main__":main()
