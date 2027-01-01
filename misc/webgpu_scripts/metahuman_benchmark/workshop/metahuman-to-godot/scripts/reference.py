"""Extract artist-facing dimension ratios locally. No portraits or identity templates are saved."""
import argparse, json, hashlib, math, re
from pathlib import Path
MODEL_SHA256='64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff'
def proportions(photo,model):
    import mediapipe as mp
    if hashlib.sha256(model.read_bytes()).hexdigest()!=MODEL_SHA256:
        raise ValueError('Expected the verified MediaPipe float16 v1 Face Landmarker')
    image=mp.Image.create_from_file(str(photo))
    api=mp.tasks.vision
    opts=api.FaceLandmarkerOptions(base_options=mp.tasks.BaseOptions(model_asset_path=str(model)),
          running_mode=api.RunningMode.IMAGE,num_faces=2,min_face_detection_confidence=.6)
    with api.FaceLandmarker.create_from_options(opts) as detector:
        faces=detector.detect(image).face_landmarks
    if len(faces)!=1: raise ValueError("Provide a single visible face")
    p=[complex(v.x*image.width,v.y*image.height) for v in faces[0]]
    line=p[263]-p[33]
    if abs(line)<85 or abs(math.atan2(line.imag,line.real))>.22: raise ValueError('Use a larger, level front portrait')
    q=[(v-(p[33]+p[263])/2)/line for v in p]
    if abs(q[1].real)>.095 or abs(q[13]-q[14])>.067:
        raise ValueError("Need a frontal, neutral, closed-mouth view")
    vals={'mouth':abs(q[61]-q[291]),'nose':abs(q[98]-q[327]),'jaw':abs(q[172]-q[397]),
          'eye_gap':abs(q[133]-q[362]),'chin':q[152].imag,'lip_height':(q[61].imag+q[291].imag)/2,
          'nose_height':q[1].imag}
    if not all(.05<v<2.8 for v in vals.values()): raise ValueError('Unusable proportions')
    return {k:round(v,5) for k,v in vals.items()}

if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('photo',type=Path)
    ap.add_argument('out',type=Path)
    ap.add_argument('--model',type=Path,required=True)
    ap.add_argument('--name',required=True)
    ap.add_argument('--preset',choices=['Victor','Isaiah','Bruce','Ada','Zuri','Aoi','Walter','Etta','Mateo'],default='Victor')
    a=ap.parse_args()
    if not re.fullmatch('[A-Za-z][A-Za-z0-9_]{1,42}',a.name):ap.error('Invalid name')
    ratios=proportions(a.photo,a.model)
    a.out.mkdir(parents=True,exist_ok=False)
    (a.out/'characters.json').write_text(json.dumps([dict(name=a.name,preset=a.preset,proportions=ratios)],indent=2))
    print('Local 2D fitting recipe ready',a.out/'characters.json')
