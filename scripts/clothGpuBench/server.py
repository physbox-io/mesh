# Cloth GPU microbench server: serves index.html and appends each POST to results.jsonl (or $BENCH_OUT).
# Run: python3 -I scripts/clothGpuBench/server.py 5191, open http://localhost:5191/ in a browser with a real GPU.
import http.server, json, sys, os
OUT = os.environ.get('BENCH_OUT') or os.path.join(os.path.dirname(os.path.abspath(__file__)), 'results.jsonl')
class H(http.server.SimpleHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length', 0)); body = self.rfile.read(n).decode()
        with open(OUT, 'a') as f: f.write(body.strip() + '\n')
        self.send_response(204); self.end_headers()
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store'); super().end_headers()
    def log_message(self, *a): pass
os.chdir(os.path.dirname(os.path.abspath(__file__)))
http.server.ThreadingHTTPServer(('0.0.0.0', int(sys.argv[1])), H).serve_forever()
