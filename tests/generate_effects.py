"""Known-ground-truth offline inverse-graphics benchmark (no model/API)."""
import argparse, json, subprocess
from pathlib import Path
import cv2
import numpy as np
p=argparse.ArgumentParser();p.add_argument("out",type=Path);a=p.parse_args()
a.out.mkdir(parents=True,exist_ok=False)
w,h,fps=320,180,24
n=72
bg=np.array([24,16,16],np.float32)
proc=subprocess.Popen(["ffmpeg","-nostdin","-v","error","-f","rawvideo","-pixel_format","bgr24","-video_size",f"{w}x{h}","-framerate",str(fps),"-i","-","-c:v","libx264","-crf","10","-pix_fmt","yuv444p",str(a.out/"reference.mp4")],stdin=subprocess.PIPE)
truth={"width":w,"height":h,"fps":fps,"objects":{"rectangle":[],**{f"particle_{i}":[] for i in range(6)}}}
for f in range(n):
    t=f/(n-1)
    img=np.zeros((h,w,3),np.uint8);img[:]=bg
    x=round(45+170*t*t);y=round(44+8*np.sin(2*np.pi*t))
    rw=round(30+12*np.sin(np.pi*t));rh=20
    alpha=.42+.58*min(1,t*2.5)
    col=tuple(int(v) for v in np.round(bg+(np.array([70,190,246])-bg)*alpha))
    cv2.rectangle(img,(x-rw//2,y-rh//2),(x-rw//2+rw-1,y-rh//2+rh-1),col,-1)
    truth["objects"]["rectangle"].append({"frame":f,"x":x-rw//2+rw/2,"y":y-rh//2+rh/2,"w":rw,"h":rh,"opacity":alpha})
    for i in range(6):
        px=round(23+i*43+24*t);py=round(102+(i%2)*29+14*t)
        color=(220,210,170) if i%2 else (130,240,120)
        cv2.circle(img,(px,py),4,color,-1)
        truth["objects"][f"particle_{i}"].append({"frame":f,"x":px+.5,"y":py+.5,"w":9,"h":9,"opacity":1})
    proc.stdin.write(img.tobytes())
proc.stdin.close()
if proc.wait():raise RuntimeError("ffmpeg failed")
(a.out/"truth.json").write_text(json.dumps(truth,indent=2))

