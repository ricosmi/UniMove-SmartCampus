#!/usr/bin/env python3
"""Builds public/data/transit.json from raw OpenStreetMap (Overpass) exports in tools/raw/.
Data © OpenStreetMap contributors (ODbL)."""
import json, math, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw")
OUT = os.path.join(HERE, "..", "public", "data")
os.makedirs(OUT, exist_ok=True)

def hav(a, b):
    R = 6371000.0
    la1, lo1, la2, lo2 = map(math.radians, (a[1], a[0], b[1], b[0]))
    h = math.sin((la2-la1)/2)**2 + math.cos(la1)*math.cos(la2)*math.sin((lo2-lo1)/2)**2
    return 2*R*math.asin(math.sqrt(h))

def simplify(pts, tol=0.00004):
    if len(pts) < 3: return pts
    def perp(p, a, b):
        if a == b: return math.dist(p, a)
        x, y = p; x1, y1 = a; x2, y2 = b
        return abs((y2-y1)*x - (x2-x1)*y + x2*y1 - y2*x1) / math.dist(a, b)
    keep = [False]*len(pts); keep[0] = keep[-1] = True
    stack = [(0, len(pts)-1)]
    while stack:
        s, e = stack.pop()
        dmax, idx = 0, None
        for i in range(s+1, e):
            d = perp(pts[i], pts[s], pts[e])
            if d > dmax: dmax, idx = d, i
        if idx is not None and dmax > tol:
            keep[idx] = True; stack += [(s, idx), (idx, e)]
    return [p for p, k in zip(pts, keep) if k]

COLORS = ["#2563EB","#0891B2","#EA580C","#16A34A","#9333EA","#DB2777","#CA8A04","#0D9488",
          "#DC2626","#4F46E5","#65A30D","#C026D3","#0284C7","#D97706","#7C3AED","#059669",
          "#E11D48","#2DD4BF","#F59E0B","#6366F1","#84CC16","#F43F5E","#14B8A6"]

d = json.load(open(os.path.join(RAW, "osm_bus_routes.json")))
nodes = {e["id"]: e for e in d["elements"] if e["type"] == "node"}
ways = {e["id"]: e for e in d["elements"] if e["type"] == "way"}
rels = [e for e in d["elements"] if e["type"] == "relation"]

stops = {}
routes = []
for i, r in enumerate(rels):
    t = r.get("tags", {})
    ref = t.get("ref") or "?"
    # geometry: stitch ways in member order
    segs = []
    for m in r["members"]:
        if m["type"] == "way" and m["ref"] in ways and m.get("role", "") in ("", "forward", "backward"):
            g = [(round(p["lon"], 6), round(p["lat"], 6)) for p in ways[m["ref"]].get("geometry", [])]
            if len(g) >= 2: segs.append(g)
    line = []
    for g in segs:
        if not line:
            line = list(g); continue
        if line[-1] == g[0]: line += g[1:]
        elif line[-1] == g[-1]: line += list(reversed(g))[1:]
        elif line[0] == g[-1] and len(line) == len(segs[0]): line = list(reversed(line)) + list(reversed(g))[1:]
        elif line[0] == g[0] and len(line) == len(segs[0]): line = list(reversed(line)) + g[1:]
        else:
            # gap: connect to nearest end
            if hav(line[-1], g[0]) <= hav(line[-1], g[-1]): line += g
            else: line += list(reversed(g))
    line = simplify(line)
    # ordered stops
    seq = []
    for m in r["members"]:
        if m["type"] != "node" or m["ref"] not in nodes: continue
        role = m.get("role", "")
        if not (role.startswith("stop") or role.startswith("platform")): continue
        n = nodes[m["ref"]]
        name = n.get("tags", {}).get("name")
        if not name: continue
        key = name.strip()
        if seq and seq[-1] == key: continue
        if key not in stops:
            stops[key] = {"name": key, "pts": []}
        stops[key]["pts"].append((n["lon"], n["lat"]))
        seq.append(key)
    if len(seq) < 2: continue
    routes.append({
        "id": f"r{r['id']}", "ref": ref,
        "from": t.get("from") or seq[0], "to": t.get("to") or seq[-1],
        "operator": t.get("operator", "Transport Local SA"),
        "color": COLORS[i % len(COLORS)],
        "stops": seq,
        "line": [[round(x, 5), round(y, 5)] for x, y in line],
    })

# average stop coordinates (both directions/platforms) -> one point per stop name
stop_list = []
for k, s in stops.items():
    lon = sum(p[0] for p in s["pts"]) / len(s["pts"])
    lat = sum(p[1] for p in s["pts"]) / len(s["pts"])
    stop_list.append({"id": k, "name": k, "lon": round(lon, 6), "lat": round(lat, 6)})
lines_by_stop = {}
for r in routes:
    for s in r["stops"]:
        lines_by_stop.setdefault(s, set()).add(r["ref"])
for s in stop_list:
    s["lines"] = sorted(lines_by_stop.get(s["id"], []), key=lambda x: (len(x), x))

routes.sort(key=lambda r: (len(r["ref"]), r["ref"]))
data = {"generated": "OpenStreetMap / Overpass API", "stops": stop_list, "routes": routes}
with open(os.path.join(OUT, "transit.json"), "w") as f:
    json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
print(f"stops={len(stop_list)} routes={len(routes)} size={os.path.getsize(os.path.join(OUT,'transit.json'))//1024}KB")
for r in routes: print(r["ref"], r["from"], "->", r["to"], len(r["stops"]), "stops", len(r["line"]), "pts")

# ---------- POI: parking + bike lanes ----------
pk = json.load(open(os.path.join(RAW, "osm_parking.json")))["elements"]
parking = []
for e in pk:
    t = e.get("tags", {})
    if t.get("access") in ("private", "permit", "customers", "no", "residents"): continue
    if t.get("parking") in ("carports", "sheds", "garage_boxes"): continue
    c = e.get("center", e)
    if "lat" not in c: continue
    cap = t.get("capacity")
    parking.append({"lat": round(c["lat"], 6), "lon": round(c["lon"], 6), "name": t.get("name"),
                    "capacity": int(cap) if cap and cap.isdigit() else None, "fee": t.get("fee"),
                    "kind": t.get("parking") or "surface"})
bl = json.load(open(os.path.join(RAW, "osm_bike_lanes.json")))["elements"]
lanes = []
for e in bl:
    t = e.get("tags", {}); g = e.get("geometry") or []
    if len(g) < 2: continue
    coords = [[round(p["lon"], 6), round(p["lat"], 6)] for p in g]
    length = sum(hav(coords[i-1], coords[i]) for i in range(1, len(coords)))
    kind = "track" if t.get("highway") in ("cycleway", "path", "footway") else "lane"
    lanes.append({"name": t.get("name"), "kind": kind, "length": round(length), "coords": coords})
poi = {"parking": parking, "bikeLanes": lanes, "bikeRental": [], "bikeParking": []}
with open(os.path.join(OUT, "poi.json"), "w") as f:
    json.dump(poi, f, ensure_ascii=False, separators=(",", ":"))
print(f"parking={len(parking)} bikeLanes={len(lanes)} total_bike_km={sum(l['length'] for l in lanes)/1000:.1f}")
