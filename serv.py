import http.server
import json
import os
import socket
import socketserver
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime

START_PORT = 8080
START_TIME = time.time()
IGNORED_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build", ".cache"}
WATCHED_EXTS = (".html", ".css", ".js", ".mjs", ".json", ".riv", ".lottie", ".svg")


class Cor:
    _enabled = sys.stdout.isatty()
    VERDE = "\033[92m" if _enabled else ""
    AZUL = "\033[94m" if _enabled else ""
    AMARELO = "\033[93m" if _enabled else ""
    VERMELHO = "\033[91m" if _enabled else ""
    CIANO = "\033[96m" if _enabled else ""
    NEGRITO = "\033[1m" if _enabled else ""
    RESET = "\033[0m" if _enabled else ""


if os.name == "nt":
    os.system("")

LIVE_RELOAD_SCRIPT = """<script>
(function() {
    let lastMod = null;
    setInterval(async () => {
        try {
            const res = await fetch('/__livereload', { cache: 'no-store' });
            const text = await res.text();
            if (lastMod && lastMod !== text) location.reload();
            lastMod = text;
        } catch (_) {}
    }, 800);
})();
</script>
</body>"""


class SaveTracker:
    """Cacheia o último mtime para evitar varredura excessiva de disco a cada polling."""

    def __init__(self, root_dir: str, ttl: float = 0.5):
        self.root_dir = os.path.realpath(root_dir)
        self.ttl = ttl
        self._cached_val = "0"
        self._last_check = 0.0

    def get_latest_mtime(self) -> str:
        now = time.monotonic()
        if now - self._last_check < self.ttl:
            return self._cached_val

        latest = 0.0
        for current_root, dirs, files in os.walk(self.root_dir):
            dirs[:] = [d for d in dirs if d not in IGNORED_DIRS and not d.startswith(".")]
            for name in files:
                if name.endswith(WATCHED_EXTS):
                    full_path = os.path.join(current_root, name)
                    try:
                        mtime = os.path.getmtime(full_path)
                        if mtime > latest:
                            latest = mtime
                    except OSError:
                        pass

        self._cached_val = f"{latest:.6f}"
        self._last_check = now
        return self._cached_val


def make_handler(root_dir: str, tracker: SaveTracker):
    real_root = os.path.realpath(root_dir)

    class SupremoHandler(http.server.SimpleHTTPRequestHandler):
        extensions_map = {
            **http.server.SimpleHTTPRequestHandler.extensions_map,
            "": "application/octet-stream",
            ".mjs": "application/javascript; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".wasm": "application/wasm",
            ".riv": "application/octet-stream",
            ".lottie": "application/zip",
            ".json": "application/json; charset=utf-8",
            ".svg": "image/svg+xml; charset=utf-8",
        }

        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=real_root, **kwargs)

        def _is_safe_path(self, target_path: str) -> bool:
            resolved = os.path.realpath(target_path)
            return resolved == real_root or resolved.startswith(real_root + os.sep)

        def _send_json(self, status_code: int, payload: dict):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def end_headers(self):
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
            self.send_header("Pragma", "no-cache")
            self.send_header("Expires", "0")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With")
            super().end_headers()

        def do_OPTIONS(self):
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def _handle_proxy(self, method: str, body_bytes: bytes | None = None):
            parsed = urllib.parse.urlparse(self.path)
            query = urllib.parse.parse_qs(parsed.query)
            target_url = query.get("url", [None])[0]

            if not target_url:
                self._send_json(400, {"erro_proxy": "Parâmetro 'url' é obrigatório em /proxy?url=..."})
                return

            target_parsed = urllib.parse.urlparse(target_url)
            if target_parsed.scheme not in ("http", "https") or not target_parsed.netloc:
                self._send_json(400, {"erro_proxy": "Apenas URLs http:// ou https:// são permitidas."})
                return

            headers = {"User-Agent": "SupremoPythonServer/1.0"}
            if self.headers.get("Content-Type"):
                headers["Content-Type"] = self.headers["Content-Type"]
            if self.headers.get("Authorization"):
                headers["Authorization"] = self.headers["Authorization"]

            try:
                req = urllib.request.Request(target_url, data=body_bytes, headers=headers, method=method)
                with urllib.request.urlopen(req, timeout=15) as resp:
                    resp_body = resp.read()
                    self.send_response(resp.status)
                    content_type = resp.headers.get("Content-Type", "application/octet-stream")
                    self.send_header("Content-Type", content_type)
                    self.send_header("Content-Length", str(len(resp_body)))
                    self.end_headers()
                    self.wfile.write(resp_body)
                    print(f"{Cor.CIANO}[PROXY {method} -> {target_url}] Status {resp.status}{Cor.RESET}")
            except urllib.error.HTTPError as e:
                err_body = e.read() if e.fp else json.dumps({"erro_proxy": str(e)}).encode("utf-8")
                self.send_response(e.code)
                self.send_header("Content-Type", e.headers.get("Content-Type", "application/json"))
                self.send_header("Content-Length", str(len(err_body)))
                self.end_headers()
                self.wfile.write(err_body)
            except Exception as e:
                self._send_json(502, {"erro_proxy": str(e)})

        def do_GET(self):
            clean_path = urllib.parse.urlparse(self.path).path

            if clean_path == "/__livereload":
                payload = tracker.get_latest_mtime().encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            if clean_path == "/status":
                self._send_json(
                    200,
                    {
                        "servidor": "Supremo Python Server",
                        "online": True,
                        "uptime_segundos": round(time.time() - START_TIME, 1),
                        "diretorio": real_root,
                    },
                )
                return

            if clean_path == "/proxy":
                self._handle_proxy("GET")
                return

            local_path = os.path.realpath(self.translate_path(clean_path))
            if not self._is_safe_path(local_path):
                self._send_json(403, {"erro": "Acesso negado fora do diretório raiz."})
                return

            if os.path.isdir(local_path):
                index_candidate = os.path.join(local_path, "index.html")
                if os.path.isfile(index_candidate):
                    local_path = index_candidate

            if local_path.endswith(".html") and os.path.isfile(local_path):
                with open(local_path, "r", encoding="utf-8", errors="ignore") as f:
                    content = f.read()

                if "</body>" in content:
                    content = content.replace("</body>", LIVE_RELOAD_SCRIPT, 1)
                else:
                    content += LIVE_RELOAD_SCRIPT

                encoded = content.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)
                return

            super().do_GET()

        def do_POST(self):
            raw_len = self.headers.get("Content-Length", "0")
            try:
                content_length = max(0, int(raw_len))
            except ValueError:
                content_length = 0

            raw_data = self.rfile.read(content_length) if content_length > 0 else b""
            clean_path = urllib.parse.urlparse(self.path).path

            if clean_path == "/proxy":
                self._handle_proxy("POST", raw_data)
                return

            texto_data = raw_data.decode("utf-8", errors="replace")
            print(f"\n{Cor.AMARELO}{Cor.NEGRITO}[POST RECEBIDO em {self.path}]{Cor.RESET}")
            try:
                json_obj = json.loads(texto_data)
                print(f"{Cor.CIANO}{json.dumps(json_obj, indent=2, ensure_ascii=False)}{Cor.RESET}\n")
            except json.JSONDecodeError:
                json_obj = texto_data
                print(f"{Cor.CIANO}{texto_data}{Cor.RESET}\n")

            self._send_json(
                200,
                {
                    "status": "sucesso",
                    "mensagem": "Dados recebidos pelo Super Servidor!",
                    "rota": self.path,
                    "recebido": json_obj,
                },
            )

        def log_message(self, format, *args):
            msg = format % args if args else format
            if "/__livereload" in msg:
                return
            hora = datetime.now().strftime("%H:%M:%S")
            status = str(args[1]) if len(args) > 1 else ""
            if status.startswith("2"):
                cor = Cor.VERDE
            elif status.startswith("3"):
                cor = Cor.AMARELO
            else:
                cor = Cor.VERMELHO
            print(f"{Cor.AZUL}[{hora}]{Cor.RESET} {msg} -> {cor}{status}{Cor.RESET}")

    return SupremoHandler


class ReusableThreadingServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def pegar_ip_local() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.settimeout(1.0)
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"


def encontrar_porta_livre(porta_inicial: int, max_tentativas: int = 50) -> int:
    for porta in range(porta_inicial, porta_inicial + max_tentativas):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.2)
            if s.connect_ex(("127.0.0.1", porta)) != 0:
                return porta
    return porta_inicial


if __name__ == "__main__":
    root_dir = os.getcwd()
    porta = encontrar_porta_livre(START_PORT)
    ip_local = pegar_ip_local()
    url_local = f"http://localhost:{porta}"
    url_rede = f"http://{ip_local}:{porta}"

    tracker = SaveTracker(root_dir=root_dir, ttl=0.5)
    handler_cls = make_handler(root_dir=root_dir, tracker=tracker)

    with ReusableThreadingServer(("", porta), handler_cls) as httpd:
        print(f"{Cor.CIANO}{'=' * 64}{Cor.RESET}")
        print(f" {Cor.VERDE}{Cor.NEGRITO}SERVIDOR SUPREMO PYTHON ATIVO (COM LIVE RELOAD){Cor.RESET}")
        print(f" {Cor.NEGRITO}Pasta:{Cor.RESET}   {root_dir}")
        print(f" {Cor.NEGRITO}Local:{Cor.RESET}   {Cor.AZUL}{url_local}{Cor.RESET}")
        print(f" {Cor.NEGRITO}Rede:{Cor.RESET}    {Cor.AZUL}{url_rede}{Cor.RESET} (mesmo Wi-Fi)")
        print(f" {Cor.NEGRITO}Proxy:{Cor.RESET}   {url_local}/proxy?url=...")
        print(f" {Cor.NEGRITO}Status:{Cor.RESET}  {url_local}/status")
        print(f" {Cor.AMARELO}Pressione Ctrl + C para encerrar{Cor.RESET}")
        print(f"{Cor.CIANO}{'=' * 64}{Cor.RESET}")

        webbrowser.open(url_local)

        try:
            httpd.serve_forever(poll_interval=0.25)
        except KeyboardInterrupt:
            httpd.shutdown()
            print(f"\n{Cor.VERMELHO}Servidor encerrado com sucesso. Até a próxima!{Cor.RESET}")