"""
health-rul-api  ──  AWS Lambda backing the Digital Twin demo.

Returns Health Index (0-100) and Remaining Useful Life (RUL) for a manufacturing
asset from three sensor readings. The formula is intentionally simple and
explainable so it can be shown on screen and defended in a customer demo.

This is the SAME model implemented in the front-end (index.html), so the UI can
run standalone OR call this API. Wire it to API Gateway (HTTP API) and set the
front-end to fetch instead of computing locally.

Event (API Gateway proxy or direct invoke):
    { "vibration": 3.6, "temperature": 63, "flow": 96,
      "scenario": {"vibration_pct": 0.20, "flow_pct": -0.15, "temp_delta": 10} }

Response:
    { "entityId": "...", "healthIndex": 78.1, "rulDays": 512, "rulMonths": 16.8,
      "stress": {...}, "status": "HEALTHY", "model": {...} }
"""

import json

# ---- Model constants (mirror the TwinMaker entity properties) ---------------
SENSORS = {
    "vibration":   {"nom": 2.8, "danger": 11.2, "min": 0.5, "max": 12},
    "temperature": {"nom": 55,  "danger": 105,  "min": 30,  "max": 120},
    "flow":        {"nom": 100, "danger": 55,   "min": 40,  "max": 120},  # low flow = bad
}
W = {"vib": 0.45, "temp": 0.35, "flow": 0.20}   # health-index weights (sum = 1)
HI_FAIL = 30            # failure threshold on the health index
RATE_BASE = 0.5        # HI lost per month at zero stress
RATE_STRESS = 4.5      # extra HI lost per month at full stress


def clamp(x, lo=0.0, hi=1.0):
    return max(lo, min(hi, x))


def compute(vibration, temperature, flow):
    s = SENSORS
    sv = clamp((vibration - s["vibration"]["nom"]) / (s["vibration"]["danger"] - s["vibration"]["nom"]))
    st = clamp((temperature - s["temperature"]["nom"]) / (s["temperature"]["danger"] - s["temperature"]["nom"]))
    sf = clamp((s["flow"]["nom"] - flow) / (s["flow"]["nom"] - s["flow"]["danger"]))

    stress = W["vib"] * sv + W["temp"] * st + W["flow"] * sf
    hi = clamp(100 * (1 - stress), 0, 100)
    rate = RATE_BASE + RATE_STRESS * stress
    rul_months = (hi - HI_FAIL) / rate if hi > HI_FAIL else 0.0
    rul_days = round(rul_months * 30.44)

    status = ("HEALTHY" if hi >= 70 else "MONITOR" if hi >= 45
              else "DEGRADED" if hi >= HI_FAIL else "CRITICAL")

    return {
        "healthIndex": round(hi, 1),
        "rulMonths": round(rul_months, 1),
        "rulDays": rul_days,
        "status": status,
        "stress": {"vibration": round(sv, 3), "temperature": round(st, 3),
                   "flow": round(sf, 3), "aggregate": round(stress, 3)},
        "degradationRatePerMonth": round(rate, 2),
    }


def apply_scenario(readings, scenario):
    """What-if: percentage bumps and deltas relative to the baseline readings."""
    v = readings["vibration"] * (1 + scenario.get("vibration_pct", 0))
    f = readings["flow"] * (1 + scenario.get("flow_pct", 0))
    t = readings["temperature"] + scenario.get("temp_delta", 0)
    return {"vibration": v, "temperature": t, "flow": f}


def handler(event, context):
    # Accept both API Gateway proxy (body string) and direct invoke (dict).
    body = event.get("body")
    payload = json.loads(body) if isinstance(body, str) else (body or event)

    readings = {
        "vibration": float(payload.get("vibration", 3.6)),
        "temperature": float(payload.get("temperature", 63)),
        "flow": float(payload.get("flow", 96)),
    }

    result = {
        "entityId": payload.get("entityId", "PUMP-CP-4021"),
        "baseline": compute(**readings),
        "model": {"weights": W, "failureThreshold": HI_FAIL,
                  "rateBase": RATE_BASE, "rateStress": RATE_STRESS},
    }

    if "scenario" in payload:
        scn_readings = apply_scenario(readings, payload["scenario"])
        result["scenario"] = compute(**scn_readings)

    return {
        "statusCode": 200,
        "headers": {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
        },
        "body": json.dumps(result),
    }


if __name__ == "__main__":
    # Local sanity check: python handler.py
    demo = {"vibration": 3.6, "temperature": 63, "flow": 96,
            "scenario": {"vibration_pct": 0.20, "flow_pct": -0.15}}
    print(json.dumps(json.loads(handler(demo, None)["body"]), indent=2))
