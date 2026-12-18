"""
GRAPES SPS — USB Serial Bridge & 144-Hour Telemetry Server
==========================================================
- Requires a physical ESP32 connected via USB COM/ttyUSB port.
- Refuses to simulate or advance time when ESP32 is disconnected.
- Logs every real sensor reading with exact timestamps to CSV & JSON.
- Serves the 144-hour dashboard on http://127.0.0.1:5000
"""

import os
import sys
import csv
import json
import time
import threading
from datetime import datetime
from flask import Flask, jsonify, request, send_from_directory, send_file
import serial
import serial.tools.list_ports

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
os.makedirs(DATA_DIR, exist_ok=True)

CSV_LOG_PATH = os.path.join(DATA_DIR, "telemetry_144h.csv")
HISTORY_JSON_PATH = os.path.join(DATA_DIR, "history_144h.json")

BAUD_RATE = 115200
MAX_HOURS = 144
MAX_SECONDS = MAX_HOURS * 3600

app = Flask(__name__, static_folder=BASE_DIR)

state_lock = threading.Lock()
serial_conn = None

telemetry_state = {
    "usb_connected": False,
    "port": None,
    "experiment_id": datetime.now().strftime("EXP_%Y%m%d_%H%M%S"),
    "running": False,
    "elapsed_sec": 0,
    "elapsed_hours": 0.0,
    "max_hours": MAX_HOURS,
    "block": 1,
    "total_blocks": 12,
    "hx711_ok": False,
    "smart_dht_ok": False,
    "ctrl_dht_ok": False,
    "mass_g": None,
    "init_mass_g": None,
    "loss_g": None,
    "loss_pct": None,
    "smart_temp": None,
    "smart_hum": None,
    "ctrl_temp": None,
    "ctrl_hum": None,
    "last_packet_ts": 0.0,
    "history": []
}

# Load persisted 144h history if resuming an existing run
if os.path.exists(HISTORY_JSON_PATH):
    try:
        with open(HISTORY_JSON_PATH, "r", encoding="utf-8") as f:
            saved = json.load(f)
            if isinstance(saved, dict) and "history" in saved:
                telemetry_state["experiment_id"] = saved.get("experiment_id", telemetry_state["experiment_id"])
                telemetry_state["history"] = saved["history"]
    except Exception:
        pass

def ensure_csv_header():
    if not os.path.exists(CSV_LOG_PATH):
        with open(CSV_LOG_PATH, "w", newline="", encoding="utf-8") as f:
            writer = csv.writer(f)
            writer.writerow([
                "timestamp", "clock", "elapsed_sec", "elapsed_hours", "block",
                "mass_g", "init_mass_g", "loss_g", "loss_pct",
                "smart_temp_c", "smart_hum_pct", "ctrl_temp_c", "ctrl_hum_pct"
            ])

ensure_csv_header()

def find_esp32_port():
    # Allow explicit CLI flag: python server.py COM3
    if len(sys.argv) > 1 and sys.argv[1].strip():
        return sys.argv[1].strip()

    ports = list(serial.tools.list_ports.comports())
    esp_keywords = ("cp210", "ch340", "ch341", "ftdi", "usb serial", "uart", "esp32", "usb jtag", "ttyusb", "ttyacm")
    for p in ports:
        desc = f"{p.device} {p.description} {p.manufacturer}".lower()
        if any(k in desc for k in esp_keywords):
            return p.device
    return ports[0].device if ports else None

def persist_history():
    try:
        with open(HISTORY_JSON_PATH, "w", encoding="utf-8") as f:
            json.dump({
                "experiment_id": telemetry_state["experiment_id"],
                "history": telemetry_state["history"][-8640:]  # Keep up to 144h @ 1-min resolution
            }, f)
    except Exception:
        pass

def usb_serial_worker():
    global serial_conn
    last_recorded_sec = -10

    while True:
        port_name = find_esp32_port()
        if not port_name:
            with state_lock:
                telemetry_state["usb_connected"] = False
                telemetry_state["port"] = None
                telemetry_state["running"] = False
            time.sleep(1.5)
            continue

        try:
            ser = serial.Serial(port_name, BAUD_RATE, timeout=1.5)
            time.sleep(1.2)  # Allow ESP32 USB UART to settle
            with state_lock:
                serial_conn = ser
                telemetry_state["usb_connected"] = True
                telemetry_state["port"] = port_name
                telemetry_state["last_packet_ts"] = time.time()
            print(f"[USB CONNECTED] Listening to ESP32 on {port_name} @ {BAUD_RATE} baud")

            while True:
                raw_line = ser.readline().decode("utf-8", errors="ignore").strip()
                if not raw_line:
                    # Check watchdog timeout (4 seconds without data)
                    with state_lock:
                        if time.time() - telemetry_state["last_packet_ts"] > 4.0:
                            telemetry_state["usb_connected"] = False
                    continue

                if not raw_line.startswith("{"):
                    continue

                try:
                    pkt = json.loads(raw_line)
                except json.JSONDecodeError:
                    continue

                if pkt.get("event") == "RESET_OK":
                    with state_lock:
                        telemetry_state["experiment_id"] = datetime.now().strftime("EXP_%Y%m%d_%H%M%S")
                        telemetry_state["history"] = []
                        last_recorded_sec = -10
                    persist_history()
                    continue

                if "mass_g" not in pkt:
                    continue

                now_dt = datetime.now()
                clock_str = now_dt.strftime("%H:%M:%S")
                ts_iso = now_dt.isoformat(timespec="seconds")
                elapsed_sec = int(pkt.get("elapsed_sec", 0))
                elapsed_h = round(elapsed_sec / 3600.0, 4)

                with state_lock:
                    telemetry_state["usb_connected"] = True
                    telemetry_state["port"] = port_name
                    telemetry_state["last_packet_ts"] = time.time()
                    telemetry_state["running"] = bool(pkt.get("running", False))
                    telemetry_state["elapsed_sec"] = elapsed_sec
                    telemetry_state["elapsed_hours"] = elapsed_h
                    telemetry_state["block"] = int(pkt.get("block", 1))
                    telemetry_state["hx711_ok"] = bool(pkt.get("hx711_ok", False))
                    telemetry_state["smart_dht_ok"] = bool(pkt.get("smart_dht_ok", False))
                    telemetry_state["ctrl_dht_ok"] = bool(pkt.get("ctrl_dht_ok", False))
                    telemetry_state["mass_g"] = pkt.get("mass_g")
                    telemetry_state["init_mass_g"] = pkt.get("init_mass_g")
                    telemetry_state["loss_g"] = pkt.get("loss_g")
                    telemetry_state["loss_pct"] = pkt.get("loss_pct")
                    telemetry_state["smart_temp"] = pkt.get("smart_temp")
                    telemetry_state["smart_hum"] = pkt.get("smart_hum")
                    telemetry_state["ctrl_temp"] = pkt.get("ctrl_temp")
                    telemetry_state["ctrl_hum"] = pkt.get("ctrl_hum")

                    # Record a graph point every 10 seconds (or immediately on start/reset)
                    if abs(elapsed_sec - last_recorded_sec) >= 10 or len(telemetry_state["history"]) == 0:
                        last_recorded_sec = elapsed_sec
                        point = {
                            "ts": int(time.time() * 1000),
                            "clock": clock_str,
                            "elapsed_sec": elapsed_sec,
                            "elapsed_hours": elapsed_h,
                            "block": telemetry_state["block"],
                            "mass_g": pkt.get("mass_g"),
                            "loss_pct": pkt.get("loss_pct"),
                            "smart_hum": pkt.get("smart_hum"),
                            "smart_temp": pkt.get("smart_temp"),
                            "ctrl_hum": pkt.get("ctrl_hum"),
                            "ctrl_temp": pkt.get("ctrl_temp")
                        }
                        telemetry_state["history"].append(point)

                        with open(CSV_LOG_PATH, "a", newline="", encoding="utf-8") as cf:
                            csv.writer(cf).writerow([
                                ts_iso, clock_str, elapsed_sec, elapsed_h, telemetry_state["block"],
                                pkt.get("mass_g"), pkt.get("init_mass_g"), pkt.get("loss_g"), pkt.get("loss_pct"),
                                pkt.get("smart_temp"), pkt.get("smart_hum"), pkt.get("ctrl_temp"), pkt.get("ctrl_hum")
                            ])

                        if len(telemetry_state["history"]) % 6 == 0:
                            persist_history()

        except Exception as e:
            print(f"[USB DISCONNECTED] {e}")
            with state_lock:
                serial_conn = None
                telemetry_state["usb_connected"] = False
                telemetry_state["port"] = None
                telemetry_state["running"] = False
            time.sleep(1.5)

@app.route("/")
def serve_index():
    return send_from_directory(BASE_DIR, "index.html")

@app.route("/<path:filename>")
def serve_static(filename):
    return send_from_directory(BASE_DIR, filename)

@app.route("/api/telemetry", methods=["GET"])
def api_telemetry():
    with state_lock:
        # Strict USB disconnect check
        if telemetry_state["usb_connected"] and (time.time() - telemetry_state["last_packet_ts"] > 4.0):
            telemetry_state["usb_connected"] = False
            telemetry_state["running"] = False
        return jsonify(telemetry_state)

@app.route("/api/command", methods=["POST"])
def api_command():
    data = request.get_json(silent=True) or {}
    cmd = str(data.get("cmd", "")).strip().upper()
    if not cmd:
        return jsonify({"ok": False, "error": "EMPTY_COMMAND"}), 400

    with state_lock:
        if not serial_conn or not telemetry_state["usb_connected"]:
            return jsonify({"ok": False, "error": "USB_NOT_CONNECTED"}), 409
        try:
            serial_conn.write((f"CMD:{cmd}\n").encode("utf-8"))
            serial_conn.flush()
            return jsonify({"ok": True, "sent": f"CMD:{cmd}"})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500

@app.route("/api/export/csv", methods=["GET"])
def api_export_csv():
    ensure_csv_header()
    return send_file(CSV_LOG_PATH, as_attachment=True, download_name="GRAPES_SPS_144H_Real_Telemetry.csv")

if __name__ == "__main__":
    t = threading.Thread(target=usb_serial_worker, daemon=True)
    t.start()
    print("============================================================")
    print(" GRAPES SPS 144H Server Running -> http://127.0.0.1:5000")
    print(" Plug in ESP32 via USB to start real sensor acquisition.")
    print("============================================================")
    app.run(host="127.0.0.1", port=5000, debug=False)
