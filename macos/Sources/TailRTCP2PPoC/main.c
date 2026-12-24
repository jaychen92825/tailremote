/*
 * tailrtc-p2p-poc: a one-tap test of TailRTC across the internet, without
 * Tailscale carrying any of the data. It is not part of the TailRemote app.
 *
 * Tailscale is used only to hand over the offer and answer: this tool serves
 * the test page and POST /offer on the Mac's Tailscale address (100.x) and
 * nowhere else. Both sides leave their Tailscale addresses out of the ICE
 * candidates, so the only paths ICE can find are public ones (STUN srflx /
 * prflx), or the LAN, which the page flags. Turning Tailscale off afterwards
 * then proves the data never needed it: the page notices the signaling going
 * away and checks that messages still flow both ways.
 *
 * Build on the Mac:  cd macos && TAILREMOTE_SKIP_WEBRTC=1 swift build -c release --product tailrtc-p2p-poc
 * Run from the repo root:  macos/.build/release/tailrtc-p2p-poc
 * Options: --bind <ip> (default: the Mac's Tailscale IPv4), --port <n> (8799),
 *          --page <path> (default tools/p2p-poc/index.html).
 */
#include "tailrtc.h"

#include <arpa/inet.h>
#include <errno.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

static tailrtc_t *g_rtc;
static atomic_int g_connected, g_open, g_stop;
static atomic_ulong g_received, g_sent;
static double g_t0;
static char g_srflx[80];

static double now_s(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + ts.tv_nsec / 1e9;
}

static void on_connected(void *u) { (void)u; atomic_store(&g_connected, 1); printf("[%6.2fs] ICE + DTLS connected\n", now_s() - g_t0); fflush(stdout); }
static void on_disconnected(void *u) { (void)u; atomic_store(&g_connected, 0); atomic_store(&g_open, 0); printf("[%6.2fs] disconnected\n", now_s() - g_t0); fflush(stdout); }
static void on_open(void *u, const char *label)
{
    (void)u;
    printf("[%6.2fs] DataChannel open: %s\n", now_s() - g_t0, label ? label : "");
    fflush(stdout);
    atomic_store(&g_open, 1);
}
static void on_message(void *u, const uint8_t *data, size_t len)
{
    (void)u;
    unsigned long n = atomic_fetch_add(&g_received, 1) + 1;
    char text[300];
    size_t m = len < 200 ? len : 200;
    memcpy(text, data, m);
    text[m] = '\0';
    if (n <= 3 || n % 10 == 0) {
        printf("[%6.2fs] from phone (#%lu): %s\n", now_s() - g_t0, n, text);
        fflush(stdout);
    }
    char reply[320];
    int k = snprintf(reply, sizeof(reply), "echo:%s", text);
    if (k > 0) tailrtc_send_datachannel(g_rtc, reply, (size_t)k);
}
static void on_signal(int sig) { (void)sig; atomic_store(&g_stop, 1); }

static int is_tailscale_v4(uint32_t a) { return (a & 0xFFC00000u) == 0x64400000u; }

/* Local IPv4 addresses for ICE: no loopback, no Tailscale. */
static size_t local_ipv4(char ips[][64], size_t cap, char *tailscale_ip, size_t ts_cap)
{
    struct ifaddrs *list = NULL;
    size_t n = 0;
    if (tailscale_ip && ts_cap) tailscale_ip[0] = '\0';
    if (getifaddrs(&list) != 0) return 0;
    for (struct ifaddrs *it = list; it; it = it->ifa_next) {
        if (!it->ifa_addr || it->ifa_addr->sa_family != AF_INET) continue;
        if (!(it->ifa_flags & IFF_UP) || (it->ifa_flags & IFF_LOOPBACK)) continue;
        struct in_addr in = ((struct sockaddr_in *)it->ifa_addr)->sin_addr;
        uint32_t a = ntohl(in.s_addr);
        if (is_tailscale_v4(a)) {
            if (tailscale_ip && !tailscale_ip[0]) inet_ntop(AF_INET, &in, tailscale_ip, (socklen_t)ts_cap);
            continue;
        }
        if (n < cap) inet_ntop(AF_INET, &in, ips[n++], 64);
    }
    freeifaddrs(list);
    return n;
}

static char *read_file(const char *path, size_t *len)
{
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (sz < 0) { fclose(f); return NULL; }
    char *buf = malloc((size_t)sz + 1);
    size_t got = fread(buf, 1, (size_t)sz, f);
    fclose(f);
    buf[got] = '\0';
    *len = got;
    return buf;
}

static void send_all(int fd, const char *p, size_t n)
{
    while (n > 0) {
        ssize_t w = send(fd, p, n, 0);
        if (w <= 0) { if (w < 0 && errno == EINTR) continue; return; }
        p += w;
        n -= (size_t)w;
    }
}

static void respond(int fd, int code, const char *type, const char *body, size_t len)
{
    char head[256];
    const char *reason = code == 200 ? "OK" : (code == 404 ? "Not Found" : (code == 400 ? "Bad Request" : "Error"));
    int h = snprintf(head, sizeof(head),
                     "HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %zu\r\n"
                     "Cache-Control: no-store\r\nConnection: close\r\n\r\n",
                     code, reason, type, len);
    send_all(fd, head, (size_t)h);
    send_all(fd, body, len);
}

/* Drops the phone's Tailscale candidates (the page already does), so ICE can
 * never pick a path through Tailscale. Edits the SDP in place. */
static void strip_tailscale_candidates(char *sdp)
{
    char *out = sdp;
    char *line = sdp;
    while (*line) {
        char *eol = strstr(line, "\r\n");
        size_t len = eol ? (size_t)(eol - line) + 2 : strlen(line);
        int drop = 0;
        if (strncmp(line, "a=candidate:", 12) == 0) {
            char ip[64] = {0};
            if (sscanf(line + 12, "%*s %*u %*s %*u %63s", ip) == 1) {
                struct in_addr a4;
                if (inet_pton(AF_INET, ip, &a4) == 1 && is_tailscale_v4(ntohl(a4.s_addr))) drop = 1;
                if (strncasecmp(ip, "fd7a:115c:a1e0", 14) == 0) drop = 1;
                if (drop) printf("Ignoring the phone's Tailscale candidate %s\n", ip);
            }
        }
        if (!drop) {
            memmove(out, line, len);
            out += len;
        }
        line += len;
    }
    *out = '\0';
}

/* New session for each offer, so a retry starts clean. */
static int answer_offer(const char *offer, char *answer, size_t cap)
{
    if (g_rtc) {
        tailrtc_destroy(g_rtc);
        g_rtc = NULL;
    }
    atomic_store(&g_connected, 0);
    atomic_store(&g_open, 0);
    atomic_store(&g_received, 0);
    atomic_store(&g_sent, 0);
    g_srflx[0] = '\0';

    tailrtc_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.on_connected = on_connected;
    cfg.on_disconnected = on_disconnected;
    cfg.on_datachannel_open = on_open;
    cfg.on_datachannel_message = on_message;
    cfg.tailscale_only = 0;
    g_rtc = tailrtc_create(&cfg);
    if (!g_rtc) return -10;

    const char *servers[][2] = {{"stun.cloudflare.com", "3478"}, {"stun.l.google.com", "19302"}};
    char ip[64] = {0};
    uint16_t port = 0;
    int got = -1;
    for (size_t i = 0; i < 2 && got != 0; i++) {
        got = tailrtc_gather_srflx(g_rtc, servers[i][0], (uint16_t)atoi(servers[i][1]), 2500, ip, sizeof(ip), &port);
        printf("STUN %s:%s -> %s\n", servers[i][0], servers[i][1], got == 0 ? "ok" : "no answer");
    }
    if (got == 0) {
        snprintf(g_srflx, sizeof(g_srflx), "%s:%u", ip, (unsigned)port);
        printf("Mac public address (srflx): %s\n", g_srflx);
    } else {
        printf("No public address for the Mac: only LAN candidates will be offered.\n");
    }

    char host[8][64];
    size_t host_n = local_ipv4(host, 8, NULL, 0);
    const char *ptrs[8];
    for (size_t i = 0; i < host_n; i++) ptrs[i] = host[i];
    if (host_n == 0) { ptrs[0] = "0.0.0.0"; host_n = 1; }
    g_t0 = now_s();
    int rc = tailrtc_handle_offer(g_rtc, offer, ptrs, host_n, answer, cap);
    printf("Answered the phone's offer (rc=%d). Waiting for ICE...\n", rc);
    fflush(stdout);
    return rc;
}

static void handle_client(int fd, const char *page_path)
{
    static char req[131072];
    size_t have = 0;
    char *body = NULL;
    size_t content_len = 0;
    for (;;) {
        struct pollfd p = {fd, POLLIN, 0};
        if (poll(&p, 1, 5000) <= 0) return;
        ssize_t r = recv(fd, req + have, sizeof(req) - 1 - have, 0);
        if (r <= 0) return;
        have += (size_t)r;
        req[have] = '\0';
        char *end = strstr(req, "\r\n\r\n");
        if (!end) { if (have >= sizeof(req) - 1) return; continue; }
        body = end + 4;
        const char *cl = strstr(req, "Content-Length:");
        if (!cl) cl = strstr(req, "content-length:");
        content_len = cl ? (size_t)strtoul(cl + 15, NULL, 10) : 0;
        if (content_len > sizeof(req) - 1 - (size_t)(body - req)) return;
        if (have - (size_t)(body - req) >= content_len) break;
    }
    body[content_len] = '\0';

    if (strncmp(req, "GET / ", 6) == 0 || strncmp(req, "GET /index.html ", 16) == 0) {
        size_t len = 0;
        char *page = read_file(page_path, &len);
        if (!page) {
            const char *msg = "test page not found; run from the repo root or pass --page";
            respond(fd, 404, "text/plain; charset=utf-8", msg, strlen(msg));
            return;
        }
        respond(fd, 200, "text/html; charset=utf-8", page, len);
        free(page);
    } else if (strncmp(req, "GET /ping", 9) == 0) {
        respond(fd, 200, "text/plain", "ok", 2);
    } else if (strncmp(req, "GET /stats", 10) == 0) {
        char json[256];
        int n = snprintf(json, sizeof(json),
                         "{\"connected\":%d,\"open\":%d,\"received\":%lu,\"sent\":%lu,\"srflx\":\"%s\"}",
                         atomic_load(&g_connected), atomic_load(&g_open),
                         (unsigned long)atomic_load(&g_received), (unsigned long)atomic_load(&g_sent), g_srflx);
        respond(fd, 200, "application/json", json, (size_t)n);
    } else if (strncmp(req, "POST /offer ", 12) == 0) {
        if (!strstr(body, "v=0")) {
            respond(fd, 400, "text/plain", "not an offer", 12);
            return;
        }
        printf("\nGot an offer from the phone.\n");
        strip_tailscale_candidates(body);
        static char answer[16384];
        int rc = answer_offer(body, answer, sizeof(answer));
        if (rc != 0) {
            char msg[64];
            int n = snprintf(msg, sizeof(msg), "handle_offer failed: %d", rc);
            respond(fd, 500, "text/plain", msg, (size_t)n);
            return;
        }
        respond(fd, 200, "application/sdp", answer, strlen(answer));
    } else {
        respond(fd, 404, "text/plain", "not found", 9);
    }
}

int main(int argc, char **argv)
{
    const char *bind_ip = NULL;
    const char *page = "tools/p2p-poc/index.html";
    int port = 8799;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--bind") && i + 1 < argc) bind_ip = argv[++i];
        else if (!strcmp(argv[i], "--port") && i + 1 < argc) port = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--page") && i + 1 < argc) page = argv[++i];
    }
    signal(SIGINT, on_signal);
    signal(SIGPIPE, SIG_IGN);

    char ts_ip[64];
    char host[8][64];
    size_t host_n = local_ipv4(host, 8, ts_ip, sizeof(ts_ip));
    if (!bind_ip) {
        if (!ts_ip[0]) {
            fprintf(stderr, "No Tailscale address (100.x) found on this Mac. Turn Tailscale on here first.\n");
            return 1;
        }
        bind_ip = ts_ip;
    }
    if (access(page, R_OK) != 0 && access("../tools/p2p-poc/index.html", R_OK) == 0) page = "../tools/p2p-poc/index.html";
    if (access(page, R_OK) != 0) {
        fprintf(stderr, "Can't find the test page at %s. Run this from the repo root, or pass --page.\n", page);
        return 1;
    }

    int ls = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1;
    setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons((uint16_t)port);
    if (inet_pton(AF_INET, bind_ip, &sa.sin_addr) != 1 || bind(ls, (struct sockaddr *)&sa, sizeof(sa)) != 0 || listen(ls, 8) != 0) {
        fprintf(stderr, "Can't listen on %s:%d: %s\n", bind_ip, port, strerror(errno));
        return 1;
    }
    for (size_t i = 0; i < host_n; i++) printf("LAN candidate: %s\n", host[i]);
    printf("Test page (reachable over Tailscale only):  http://%s:%d/\n", bind_ip, port);
    printf("Open it on the phone with Tailscale ON and Wi-Fi OFF, then tap the button. Ctrl+C to stop.\n");
    fflush(stdout);

    double last_send = 0, last_log = 0;
    while (!atomic_load(&g_stop)) {
        struct pollfd p = {ls, POLLIN, 0};
        int pr = poll(&p, 1, 100);
        if (pr > 0 && (p.revents & POLLIN)) {
            int fd = accept(ls, NULL, NULL);
            if (fd >= 0) {
                handle_client(fd, page);
                close(fd);
            }
        }
        if (g_rtc && atomic_load(&g_open) && now_s() - last_send >= 1.0) {
            last_send = now_s();
            unsigned long n = atomic_fetch_add(&g_sent, 1) + 1;
            char msg[96];
            int m = snprintf(msg, sizeof(msg), "mac:%lu:got=%lu", n, (unsigned long)atomic_load(&g_received));
            tailrtc_send_datachannel(g_rtc, msg, (size_t)m);
            if (now_s() - last_log >= 10.0) {
                last_log = now_s();
                tailrtc_stats_t st;
                tailrtc_get_stats(g_rtc, &st);
                printf("[%6.2fs] Mac sent %lu, received %lu, RTT %.1f ms\n", now_s() - g_t0, n,
                       (unsigned long)atomic_load(&g_received), st.rtt_ms);
                fflush(stdout);
            }
        }
    }
    printf("\nStopped. Sent %lu, received %lu.\n", (unsigned long)atomic_load(&g_sent), (unsigned long)atomic_load(&g_received));
    if (g_rtc) tailrtc_destroy(g_rtc);
    close(ls);
    return 0;
}
