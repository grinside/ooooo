# Construit le modèle YOLOE (4 585 objets) pour le navigateur + noms en français
import json, re, numpy as np, onnx, os
from onnx import numpy_helper, helper, TensorProto, utils
from ultralytics import YOLOE

OUT = "public"; os.makedirs(OUT, exist_ok=True)
m = YOLOE("yoloe-11s-seg-pf.pt")
names = [m.names[i] for i in range(len(m.names))]
m.export(format="onnx", nms=True, imgsz=640, simplify=True, opset=17)
utils.extract_model("yoloe-11s-seg-pf.onnx", "det.onnx", ["images"], ["output0"])

# Poids stockés en fp16 (fichier 2x plus léger), calcul en fp32 (aucune perte mesurable)
mo = onnx.load("det.onnx"); g = mo.graph; casts = []; news = []
for init in list(g.initializer):
    a = numpy_helper.to_array(init)
    if a.dtype == np.float32 and a.size >= 256:
        news.append(numpy_helper.from_array(a.astype(np.float16), init.name + "_h"))
        casts.append(helper.make_node("Cast", [init.name + "_h"], [init.name], to=TensorProto.FLOAT, name=init.name + "_cast"))
        g.initializer.remove(init)
g.initializer.extend(news); nodes = list(g.node); del g.node[:]; g.node.extend(casts + nodes)
onnx.save(mo, f"{OUT}/yoloe-pf.onnx")

# Traduction FR : « a X » -> article (genre) + nom ; pluriel par règles
from transformers import MarianMTModel, MarianTokenizer
tok = MarianTokenizer.from_pretrained("Helsinki-NLP/opus-mt-en-fr")
mt = MarianMTModel.from_pretrained("Helsinki-NLP/opus-mt-en-fr").eval()
import torch
def tr(batch):
    with torch.no_grad():
        enc = tok(batch, return_tensors="pt", padding=True)
        out = mt.generate(**enc, num_beams=2, max_new_tokens=24)
    return tok.batch_decode(out, skip_special_tokens=True)

def plural(s):
    w = s.split(" "); h = w[0]
    if re.search(r"(s|x|z)$", h): pass
    elif h.endswith("al") and h not in ("bal", "festival", "carnaval", "récital", "chacal"): h = h[:-2] + "aux"
    elif re.search(r"(eau|au|eu)$", h) and h not in ("pneu", "bleu"): h += "x"
    else: h += "s"
    w[0] = h; return " ".join(w)

res = []
B = 64
for i in range(0, len(names), B):
    chunk = names[i:i + B]
    outs = tr([f"I see a {n}." for n in chunk])
    for n, o in zip(chunk, outs):
        o = o.strip().rstrip(".").strip()
        mm = re.match(r"^(?:je vois|j'ai vu|je regarde)\s+(une\s|un\s|des\s|du\s|de la\s|de l'|l'|les\s|le\s|la\s)(.+)$", o, re.I)
        if mm:
            art, noun = mm.group(1).strip().lower(), mm.group(2).strip()
            g = "f" if art in ("une", "la", "de la") else "m"
        else:
            noun, g = o, "m"
        noun = noun.strip(" .,'\"")
        if not noun: noun = n
        res.append([noun, plural(noun), g])
    print(i, res[-1], flush=True)
json.dump({"en": names, "fr": res}, open(f"{OUT}/labels.json", "w"), ensure_ascii=False)
print("OK", len(res))
