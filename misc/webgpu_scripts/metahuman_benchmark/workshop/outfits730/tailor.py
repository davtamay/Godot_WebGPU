from glb import *
import math
from functools import lru_cache
from math import cos,sin,pi
def rgb(s):
 return np.array([int(s[i:i+2],16)/255 for i in (0,2,4)])
styles=[
 # tunic, trousers, mantle, edging, sash, leather, trousers above boot
 "3E5346 3D3934 25513F 9D783F 803620 553123 61503D", # Nessa
 "384157 333844 495C6C A47D48 732D29 442F27 48424C", # Hale
 "835037 453C39 91482B A17B47 2A545E 42262A 483A37",
 "6E3448 423142 67233B 99673D 925027 53352D 5B3548",
 "494079 352B4B 372454 9988A9 305567 332646 443357",
 "455835 2C3830 314831 907039 856034 453228 555440",
 "A49D7C 684633 326578 96703A 7A332E 653726 775640",
 "345975 3C3236 2F485F 9A7447 A36530 4D2C1E 473A3A"]
def loft(rows,col,n=24,offset=0,shape=1.,fold=0.,warp=None, caps=False):
 # y, x radius, z radius, center z, center x
 start=len(pts)
 for i,row in enumerate(rows):
  y,a,d,z,x=(list(row)+[0,0])[:5]
  for j in range(n):
   t=2*pi*j/n+offset
   c,s=cos(t),sin(t)
   scale=1+fold*(sin(7*t+.5)+.45*cos(11*t))
   p=[x+a*math.copysign(abs(s)**shape,s)*scale,y,z+d*math.copysign(abs(c)**shape,c)*scale]
   if warp:p=warp(p,t,i)
   pts.append(p)
   tone=1+fold*4.1*sin(7*t+.5)
   if n>=12:
    tone*=.92+.061*cos(5*t)+.053*sin(t*3)
    if i==0:tone*=.75
   base=rgb(col)
   colors.append((.9*base+.1*base.mean())*tone)
   if i:
    k=start+(i-1)*n+j
    l=start+(i-1)*n+(j+1)%n
    tri.extend([[k,l,k+n],[l,l+n,k+n]])
 if caps:
  e=start+(len(rows)-1)*n
  for j in range(1,n-1): tri.extend([[start,start+j+1,start+j],[e,e+j,e+j+1]])
def jewel(x,y,z,w,h,color):
 loft([(y-h,.001,.001,z,x),(y,w,.012,z,x),(y+h,.001,.001,z,x)],color,8)
def strap(xa,ya,xb,yb,w,color):
 rows=[]
 for r in np.linspace(0,1,16):
  x=xa+(xb-xa)*r
  y=ya+(yb-ya)*r
  z=.026+.155*math.sqrt(max(.1,1-(x/.22)**2))
  rows.append((y,w,.012,z,x))
 loft(rows,color,8,shape=.45,caps=True)
def leg(side,id):
 cuff=[.39,.48,.28,.275,.36,.445,.27,.33][id]
 def tube(rows,col,f=0,**kw):
  loft([(y,rx,rz,z,side*x)for y,x,z,rx,rz in rows],col,16,fold=f,**kw)
 # Full leg under breeches, knee darts and short folds above boots.
 tube([(.15,.136,-.007,.051,.06),(.3,.139,-.011,.079 if cuff<.3 else .067,.08 if cuff<.3 else .073),(.4,.136,-.011,.085 if cuff<.4 else .07,.087 if cuff<.4 else .076),(.467,.13,-.006,.085 if cuff<.46 else .075,.091 if cuff<.46 else .081),(.49,.125,.001,.083,.089),(.51,.118,.008,.079,.09),(.54,.116,.015,.084,.092),(.58,.11,.021,.079,.087),(.64,.108,.024,.089,.098),(.68,.105,.026,.098,.107),(.726,.104,.031,.102,.113),(.749,.104,.033,.101,.114),(.778,.104,.033,.094,.095),(.815,.104,.033,.088,.086)],pants,.018)
 tube([(-.007,.155,.085,.082,.17),(.022,.155,.085,.084,.17)],'261F20',shape=.63,caps=True)
 tube([(.019,.155,.085,.083,.169),(.038,.155,.085,.083,.168),(.063,.153,.078,.079,.157),(.083,.146,.04,.069,.122),(.109,.136,.005,.059,.083),(.135,.133,-.005,.063,.073),(.15,.134,-.006,.064,.075),(.17,.135,-.007,.061,.07),(.21,.136,-.008,.075,.078),((.21+cuff-.04)*.5,.137,-.01,.089,.089),(cuff-.04,.137,-.01,.091,.092),(cuff,.137,-.01,.089,.09)],leather,shape=.68)
 tube([(cuff-.045,.137,-.01,.101,.102),(cuff-.01,.137,-.01,.101,.102),(cuff+.003,.137,-.01,.097,.098),(cuff+.006,.137,-.01,.074,.075)],'422820' if id!=1 else cloak)
 for y in [cuff-.012]:
  tube([(y,.136,-.007,.104,.106),(y+.009,.136,-.007,.104,.106)],trim)
 tube([(cuff-.026,.137,-.01,.102,.104),(cuff-.013,.137,-.01,.102,.104),(cuff+.009,.137,-.01,.095,.094),(cuff+.01,.137,-.01,.059,.059)],leather)
 tube([(.73,.104,.031,.103,.116),(.754,.104,.031,.103,.118),(.762,.104,.031,.096,.103)],pants)
def make(id):
 global top,short,cloak,trim,accent,leather,pants
 top,short,cloak,trim,accent,leather,pants=styles[id].split()
 global leg_end
 for side in [-1,1]: leg(side,id)
 leg_end=len(pts)
 # skirt split optically into four panels with shaped hems and side vents
 base=[.835,.765,.86,.705,.679,.819,.71,.865][id]
 def hem(p,t,i):
  p[1]+=(.045*sin(2*t)**2+(.05*sin(t) if id in [2,4,7] else 0))*(1-.23*i)
  return p
 def skirt(z,h):
  return (h,.248+z,.175+z,.027)
 loft([skirt(0,base),skirt(0,base+.024),((base+1.04)/2,.231,.164,.025),(1.04,.211,.16,.017),(1.09,.195,.149,.017)],top if id in [0,3,5] else cloak,40,fold=.023,warp=hem)
 loft([skirt(.002,base),skirt(.002,base+.018)],trim,40,fold=.023,warp=hem)
 # double waist belt, brass clasp, hanging pouch
 loft([(.993,.222,.171,.018),(1.029,.22,.169,.018),(1.099,.211,.157,.018)],accent,36,fold=.012)
 loft([(1.016,.234,.189,.017),(1.067,.232,.187,.017)],leather,32)
 jewel(0,1.043,.214,.045,.038,trim)
 jewel(0,1.043,.227,.024,.022,accent)
 for s in ([-1,1] if id in [3,7] else [1 if id!=2 else -1]):
  x=.198*s
  loft([(.914,.05,.037,.106,x),(.928,.063,.047,.106,x),(.995,.062,.05,.106,x),(1.044,.053,.036,.103,x)],leather,12,shape=.49,caps=True)
  loft([(.974,.064,.053,.105,x),(1.03,.064,.051,.104,x),(1.052,.048,.036,.104,x)],'865337',12,shape=.54,caps=True)
  jewel(x,.985,.16,.012,.012,trim)
 # cowl, tippet, and mantles
 length=[.233,.125,.123,.315,.365,.27,.128,.16][id]
 width=[.326,.286,.291,.336,.361,.341,.285,.303][id]
 def cowl(p,t,i):
  q=max(0,(1.62-p[1])/.25)
  p[1]-=q*(.104*abs(cos(t))**4+(.076*sin(t) if id in [0,2,7] else 0))
  p[2]+=.025*q
  return p
 y=1.62-length*.58
 z=.176 if length>.18 else .154
 rows=[(y,width,z,-.014),(y+.021,width-.003,z-.002,-.014),(1.567,.267,.144,-.018),(1.611,.208,.124,-.024),(1.644,.135,.11,-.014),(1.65,.077,.079,-.011)]
 if id!=6:
  loft(rows,cloak,40,fold=.031,warp=cowl)
  loft([(r[0],r[1]+.003,r[2]+.003,r[3])for r in rows[:2]],trim,40,fold=.031,warp=cowl)
 if id in [0,2,4,5,7]:
  # Folded scarf and high rear collar
  def scarf(p,t,i):
   p[1]-=.053*cos(t)+.012*sin(t*3)+.012*sin(t)
   return p
  loft([(1.573,.19,.19,-.005),(1.611,.19,.193,-.005),(1.646,.167,.169,-.013),(1.662,.17,.171,-.012),(1.69,.122,.114,-.027),(1.666,.069,.08,-.012)],accent if id!=5 else cloak,36,fold=.019,warp=scarf)
  jewel(-.087,1.561,.166,.027,.031,trim)
 if id in [1,5]:
  for side in ([1,-1] if id==1 else [-1]):
   for t in range(3):
    h=1.355+t*.068
    x=side*(.288-.026*t)
    loft([(h,.111,.126,-.03,x),(h+.045,.112,.126,-.033,x),(h+.093,.085,.108,-.036,x),(h+.118,.027,.051,-.038,x)],cloak if id==1 else leather,16,caps=True)
    loft([(h,.113,.128,-.03,x),(h+.013,.114,.128,-.031,x)],trim,16)
   jewel(side*.258,1.502,.1,.035,.038,trim)
 if id in [0,1,2,5,7]:
  strap(-.138,1.042,.145,1.519,.033 if id!=1 else .026,leather)
  if id in [1,7]:
   strap(.14,1.04,-.14,1.502,.03,accent)
   if id==7:
    jewel(0,1.278,.191,.041,.043,trim)
    jewel(0,1.278,.202,.026,.03,leather)
  jewel(-.049,1.196,.197,.021,.022,trim)
 if id in [3,4,6]:
  for s in [-1,1]:
   if id!=6:strap(.069*s,1.05,.117*s,1.545,.021 if id!=4 else .011,accent if id!=4 else trim)
   if id==6:
    loft([(1.365,.02,.013,.168,s*.097),(1.418,.023,.017,.153,s*.1),(1.485,.023,.022,.133,s*.115),(1.583,.023,.023,.089,s*.12),(1.635,.023,.041,.015,s*.115),(1.59,.023,.036,-.082,s*.11),(1.383,.023,.02,-.154,s*.116),(1.089,.023,.02,-.122,s*.074)],accent,8,shape=.46)
    jewel(.1*s,1.383,.184,.015,.018,trim)
  for col in range(4):
   jewel(0,1.136+.064*col,.188 if id==6 else .165,.015,.016,trim)
 if id==6:
  loft([(1.066,.108,.018,.16),(1.304,.128,.018,.167),(1.408,.107,.017,.145)],cloak,16,shape=.36,caps=True)
 if id==3:
  loft([(1.565,.208,.172,-.018),(1.619,.169,.145,-.025),(1.635,.164,.135,-.023),(1.641,.081,.08,-.025)],'785938',32,fold=.044)
 if id==1:
  loft([(1.09,.199,.154,.015),(1.22,.201,.157,.013),(1.355,.226,.188,.004),(1.446,.225,.172,-.008),(1.52,.17,.144,-.017)],cloak,28,shape=.87)
  jewel(0,1.341,.198,.059,.086,trim)
  jewel(0,1.336,.209,.04,.056,accent)

 # Engraved border rivets and clasps
 for k in [-2,-1,1,2]:
  x=k*.071
  z=.017+.19*math.sqrt(1-(x/.234)**2)
  jewel(x,1.041,z,.007,.009,trim)
 if id in [3,4,6]:
  for k in range(-4,5):
   a=k/4
   jewel(a*.096,1.35+a*a*.086,.185-a*a*.013,.009,.012,trim)
  jewel(0,1.326,.188,.022,.035,trim)
  jewel(0,1.326,.197,.014,.022,accent)
 if id in [0,5]:
  for k in range(5):
   a=k/4
   jewel(-.084+.14*a,1.157+.216*a,.193-.011*abs(a-.5),.007,.01,trim)
 if id==1:
  for h in [1.134,1.195,1.256]:
   loft([(h-.058,.214,.173,.014),(h-.045,.213,.173,.014),(h,.207,.165,.014)],'364963',28,shape=.85)
   loft([(h-.058,.216,.174,.014),(h-.052,.216,.174,.014)],trim,28,shape=.85)
 # Shoulder quiver, travel pack and bedroll, all carried by spine.
 global rigid
 rigid=len(pts)
 if id in [2,5]:
  sign=-1 if id==2 else 1
  def tilt(p,t,i):
   p[0]+=sign*(p[1]-1.3)*.53
   return p
  loft([(1.014,.066,.064,-.176),(1.574,.086,.086,-.223)],leather,16,warp=tilt,caps=True)
  for h in [1.04,1.49,1.555]:
   loft([(h,.089,.089,-.219 if h>1.2 else -.18),(h+.024,.091,.091,-.22 if h>1.2 else -.182)],trim,16,warp=tilt)
  for j in range(5):
   x=.048*sin(1.257*j)
   z=-.225+.05*cos(1.257*j)
   h=1.811+sin(1.257*j)*.035
   loft([(1.57,.005,.005,z,x),(h,.005,.005,z,x)],'BD834D',6,warp=tilt,caps=True)
   loft([(h-.104,.005,.005,z,x),(h-.064,.019,.012,z,x),(h-.01,.014,.008,z,x)],accent if j%2 else 'C5BFA0',6,warp=tilt,caps=True)
 if id in [3,7]:
  size=.162 if id==3 else .21
  loft([(1.059,size*.9,.087,-.205),(1.09,size,.101,-.21),(1.45,size,.106,-.216),(1.475,size*.85,.09,-.21)],leather,16,shape=.41,caps=True)
  loft([(1.313,size*1.02,.115,-.218),(1.463,size*1.02,.116,-.218),(1.484,size*.89,.11,-.214)],'99633F',16,shape=.4,caps=True)
  for side in [-1,1]:
   loft([(1.165,.023,.018,-.32,side*.089),(1.47,.023,.018,-.327,side*.089)],'412A25',8,shape=.4,caps=True)
   jewel(side*.089,1.285,-.338,.023,.023,trim)
  if id==7:
   def roll(p,t,i):return [p[1],1.522+p[0],p[2]-.222]
   loft([(-.274,.08,.08),(.274,.08,.08)],accent,20,warp=roll,caps=True)
   for x in [-.16,.16]:
    loft([(x-.014,.084,.084),(x+.014,.084,.084)],leather,20,warp=roll)

 if id==4:
  # Proper closed fabric hood. Bind to head joint in assemble.py.
  def hood(p,t,i):
   return [p[0],1.782-p[2],p[1]+.037*max(-cos(t),0)]
  loft([(-.231,.004,.004),(-.204,.097,.162),(-.147,.154,.221),(-.073,.166,.25),(.019,.17,.252),(.102,.154,.236),(.127,.147,.222),(.131,.135,.209)],cloak,32,shape=.84,warp=hood)
  loft([(.11,.153,.231),(.127,.149,.225),(.133,.138,.21)],trim,32,shape=.84,warp=hood)
