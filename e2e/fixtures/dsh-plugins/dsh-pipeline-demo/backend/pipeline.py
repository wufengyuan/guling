"""Demo medical data pipeline backend (standard library only; synthetic data).

Started by the plugin's Host part with `python3 -u -I pipeline.py`; listens on a free loopback port and prints
`READY <port> <python version>`. Endpoints: GET /sample.csv, POST /run (CSV body; empty body = generated sample).
Every record it generates is fictional; results are written under PIPELINE_OUT (a temporary directory).
"""
import csv
import hashlib
import io
import json
import os
import platform
import random
import sqlite3
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

STANDARD = [
    ("record_id", ["病案号", "住院号", "record_id"]),
    ("sex", ["性别", "sex"]),
    ("age", ["年龄", "age"]),
    ("admit_date", ["入院日期", "admission_date"]),
    ("discharge_date", ["出院日期", "discharge_date"]),
    ("diagnosis", ["主要诊断", "诊断", "diagnosis"]),
    ("sbp", ["收缩压", "sbp"]),
    ("dbp", ["舒张压", "dbp"]),
    ("glucose", ["空腹血糖", "glucose"]),
]
ICD = {"高血压": "I10", "原发性高血压": "I10", "2型糖尿病": "E11.9", "糖尿病": "E11.9", "冠心病": "I25.1", "慢性肾脏病": "N18.9", "社区获得性肺炎": "J18.9", "肺炎": "J18.9", "脑梗死": "I63.9", "慢阻肺": "J44.9"}
STAGES = [("collect", "数据采集"), ("profile", "数据探查"), ("map", "字段映射"), ("clean", "数据清洗"), ("standardize", "术语标准化"), ("qc", "质量校验"), ("deidentify", "隐私脱敏"), ("load", "入库输出")]
OUT = os.environ.get("PIPELINE_OUT") or os.path.join("/tmp", "guling-demo-pipeline")


def sample_csv() -> str:
    """251 fictional records: 11 exact duplicates and 18 records with injected defects."""
    rnd = random.Random(51)
    names = list(ICD.keys())
    rows = []
    for i in range(240):
        sbp = rnd.randint(105, 178)
        rows.append([f"S-{i + 1:04d}", rnd.choice(["男", "女"]), str(rnd.randint(18, 92)), f"2026-{rnd.randint(1, 10):02d}-{rnd.randint(1, 28):02d}", f"2026-11-{rnd.randint(1, 20):02d}", rnd.choice(names), str(sbp), str(sbp - rnd.randint(30, 55)), f"{rnd.uniform(4.2, 11.5):.1f}"])
    for k in rnd.sample(range(240), 18):
        defect = k % 4
        if defect == 0:
            rows[k][5] = ""  # missing diagnosis
        elif defect == 1:
            rows[k][2] = str(rnd.choice([-3, 141, 160]))  # age out of range
        elif defect == 2:
            rows[k][1] = "未知"  # invalid sex
        else:
            rows[k][6] = "abc"  # non-numeric blood pressure
    dups = [list(rows[k]) for k in rnd.sample(range(240), 11)]
    rows.extend(dups)
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(["病案号", "性别", "年龄", "入院日期", "出院日期", "主要诊断", "收缩压", "舒张压", "空腹血糖"])
    w.writerows(rows)
    return out.getvalue()


def run(text: str, file_name: str) -> dict:
    run_id = time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]
    stages, log = [], []

    def stage(key, fn):
        t0 = time.perf_counter()
        result = fn()
        ms = round((time.perf_counter() - t0) * 1000, 1)
        name = dict(STAGES)[key]
        stages.append({"key": key, "name": name, "in": result[0], "out": result[1], "ms": ms, "issues": result[2]})
        log.append(f"{time.strftime('%H:%M:%S')} {name}：输入 {result[0]} 行，输出 {result[1]} 行（{ms} ms）")
        return result

    reader = list(csv.reader(io.StringIO(text)))
    header, body = (reader[0], reader[1:]) if reader else ([], [])
    stage("collect", lambda: (len(body), len(body), []))
    empty = sum(1 for r in body for c in r if c.strip() == "")
    stage("profile", lambda: (len(body), len(body), [f"空值 {empty} 个", f"字段 {len(header)} 个"]))
    mapping, index = [], {}
    for std, aliases in STANDARD:
        hit = next((h for h in header if h.strip() in aliases), None)
        mapping.append({"source": hit or "（缺失）", "standard": std})
        if hit is not None:
            index[std] = header.index(hit)
    records = [{std: (r[i].strip() if i < len(r) else "") for std, i in index.items()} for r in body]
    stage("map", lambda: (len(body), len(records), [f"映射 {len(index)}/{len(STANDARD)} 个标准字段"]))
    seen, unique, duplicates = set(), [], []
    for r in records:
        key = json.dumps(r, sort_keys=True, ensure_ascii=False)
        (duplicates if key in seen else unique).append(r)
        seen.add(key)
    stage("clean", lambda: (len(records), len(unique), [f"完全重复 {len(duplicates)} 条"]))
    unmapped = 0
    for r in unique:
        r["icd10"] = ICD.get(r.get("diagnosis", ""), "")
        if r.get("diagnosis") and not r["icd10"]:
            unmapped += 1
    stage("standardize", lambda: (len(unique), len(unique), [f"诊断映射 ICD-10，未匹配 {unmapped} 条"]))
    passed, quarantine, dims = [], [], {"completeness": 0, "validity": 0, "consistency": 0, "uniqueness": 0, "conformity": 0}
    for r in unique:
        problems = []
        if not r.get("diagnosis"):
            problems.append("缺少主要诊断")
        if not r.get("age", "").lstrip("-").isdigit() or not 0 <= int(r.get("age", "-1")) <= 120:
            problems.append("年龄越界")
        if r.get("sex") not in ("男", "女"):
            problems.append("性别取值无效")
        if not r.get("sbp", "").isdigit():
            problems.append("血压非数值")
        (quarantine if problems else passed).append({**r, "problems": "；".join(problems)})
    total = max(len(unique), 1)
    dims["completeness"] = round(100 * sum(1 for r in unique if r.get("diagnosis")) / total, 1)
    dims["validity"] = round(100 * len(passed) / total, 1)
    dims["consistency"] = round(100 * sum(1 for r in unique if r.get("admit_date", "") <= r.get("discharge_date", "~")) / total, 1)
    dims["uniqueness"] = round(100 * len(unique) / max(len(records), 1), 1)
    dims["conformity"] = round(100 * sum(1 for r in unique if r.get("icd10")) / total, 1)
    stage("qc", lambda: (len(unique), len(passed), [f"隔离 {len(quarantine)} 条"]))
    for r in passed:
        r["record_id"] = "P-" + hashlib.sha256(("demo-salt:" + r.get("record_id", "")).encode()).hexdigest()[:12]
    stage("deidentify", lambda: (len(passed), len(passed), ["病案号替换为不可逆假名"]))

    def load():
        os.makedirs(os.path.join(OUT, run_id), exist_ok=True)
        base = os.path.join(OUT, run_id)
        cols = ["record_id", "sex", "age", "admit_date", "discharge_date", "diagnosis", "icd10", "sbp", "dbp", "glucose"]
        with open(os.path.join(base, "governed.csv"), "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
            w.writeheader()
            w.writerows(passed)
        with open(os.path.join(base, "quarantine.csv"), "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=[*cols, "problems"], extrasaction="ignore")
            w.writeheader()
            w.writerows(quarantine)
        db = sqlite3.connect(os.path.join(base, "warehouse.sqlite"))
        db.execute(f"create table records ({', '.join(c + ' text' for c in cols)})")
        db.executemany(f"insert into records values ({', '.join('?' for _ in cols)})", [[r.get(c, "") for c in cols] for r in passed])
        db.commit()
        db.close()
        return (len(passed), len(passed), [])

    stage("load", load)
    quality = round(sum(dims.values()) / len(dims), 1)
    report = {"run": run_id, "quality": quality, "dimensions": dims}
    with open(os.path.join(OUT, run_id, "quality-report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    outputs = [os.path.join(OUT, run_id, n) for n in ("governed.csv", "quarantine.csv", "quality-report.json", "warehouse.sqlite")]
    return {
        "run": run_id, "file": file_name, "python": platform.python_version(), "stages": stages, "mapping": mapping, "log": log, "outputs": outputs,
        "kpi": {"collected": len(body), "duplicates": len(duplicates), "quarantined": len(quarantine), "loaded": len(passed), "quality": quality, "ms": round(sum(s["ms"] for s in stages), 1)},
        "quality": dims, "quarantineSample": [{"record": q.get("record_id", ""), "problems": q["problems"]} for q in quarantine[:20]],
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # no request logging
        pass

    def send(self, status, body, ctype="application/json; charset=utf-8"):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.split("?")[0] == "/sample.csv":
            return self.send(200, sample_csv().encode("utf-8"), "text/csv; charset=utf-8")
        if self.path.split("?")[0] == "/health":
            return self.send(200, {"ok": True, "python": platform.python_version()})
        self.send(404, {"error": "not found"})

    def do_POST(self):
        if self.path.split("?")[0] != "/run":
            return self.send(404, {"error": "not found"})
        n = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(n) if n > 0 else b""
        name = "sample_medical_records.csv"
        if "name=" in self.path:
            name = self.path.split("name=", 1)[1].split("&")[0][:120] or name
        try:
            text = raw.decode("utf-8-sig") if raw else sample_csv()
            self.send(200, run(text, name if raw else "sample_medical_records.csv"))
        except Exception as error:  # report, never crash the backend
            self.send(400, {"error": f"处理失败：{error}"})


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    print(f"READY {server.server_address[1]} {platform.python_version()}", flush=True)
    server.serve_forever()
