/*
 * tailrtc-p2p-poc: a stand-alone test of TailRTC across the internet,
 * without Tailscale, port forwarding or a signaling server. It is not part of
 * the TailRemote app and doesn't touch its connection flow.
 *
 * 1. Reads the browser's offer (one base64 line from tools/p2p-poc/index.html).
 * 2. Asks a public STUN server (Cloudflare, then Google) for this Mac's public
 *    address, from the same UDP socket TailRTC uses.
 * 3. Prints the answer as one base64 line to paste back into the page.
 * 4. Once the DataChannel opens: echoes every message and sends a numbered
 *    message every second, so data is seen going both ways.
 *
 * Build on the Mac:  cd macos && TAILREMOTE_SKIP_WEBRTC=1 swift build -c release --product tailrtc-p2p-poc
 */
#include "tailrtc.h"

#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static tailrtc_t *g_rtc;
static atomic_int g_open;
static atomic_int g_stop;
static atomic_ulong g_received;

static double now_s(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + ts.tv_nsec / 1e9;
}
static double g_t0;

static void on_connected(void *u) { (void)u; printf("[%6.2fs] ICE + DTLS connected\n", now_s() - g_t0); fflush(stdout); }
static void on_disconnected(void *u) { (void)u; printf("[%6.2fs] disconnected\n", now_s() - g_t0); fflush(stdout); atomic_store(&g_stop, 1); }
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
    atomic_fetch_add(&g_received, 1);
    char text[300];
    size_t n = len < 200 ? len : 200;
    memcpy(text, data, n);
    text[n] = '\0';
    printf("[%6.2fs] from phone: %s\n", now_s() - g_t0, text);
    fflush(stdout);
    char reply[320];
    int m = snprintf(reply, sizeof(reply), "echo:%s", text);
    if (m > 0) tailrtc_send_datachannel(g_rtc, reply, (size_t)m);
}
static void on_signal(int sig) { (void)sig; atomic_store(&g_stop, 1); }

/* ---- base64 ---- */
static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static char *b64_encode(const char *in, size_t len)
{
    char *out = malloc(((len + 2) / 3) * 4 + 1);
    size_t o = 0;
    for (size_t i = 0; i < len; i += 3) {
        uint32_t v = (uint8_t)in[i] << 16;
        if (i + 1 < len) v |= (uint8_t)in[i + 1] << 8;
        if (i + 2 < len) v |= (uint8_t)in[i + 2];
        out[o++] = B64[(v >> 18) & 63];
        out[o++] = B64[(v >> 12) & 63];
        out[o++] = i + 1 < len ? B64[(v >> 6) & 63] : '=';
        out[o++] = i + 2 < len ? B64[v & 63] : '=';
    }
    out[o] = '\0';
    return out;
}

static char *b64_decode(const char *in)
{
    size_t len = strlen(in);
    char *out = malloc(len * 3 / 4 + 4);
    size_t o = 0;
    uint32_t v = 0;
    int bits = 0;
    for (size_t i = 0; i < len; i++) {
        const char *p = strchr(B64, in[i]);
        if (in[i] == '=' || !p || !in[i]) continue;
        v = (v << 6) | (uint32_t)(p - B64);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[o++] = (char)((v >> bits) & 0xFF);
        }
    }
    out[o] = '\0';
    return out;
}

/* Local IPv4 addresses, without loopback and Tailscale (100.64.0.0/10). */
static size_t local_ipv4(char ips[][64], size_t cap)
{
    struct ifaddrs *list = NULL;
    size_t n = 0;
    if (getifaddrs(&list) != 0) return 0;
    for (struct ifaddrs *it = list; it && n < cap; it = it->ifa_next) {
        if (!it->ifa_addr || it->ifa_addr->sa_family != AF_INET) continue;
        if (!(it->ifa_flags & IFF_UP) || (it->ifa_flags & IFF_LOOPBACK)) continue;
        uint32_t a = ntohl(((struct sockaddr_in *)it->ifa_addr)->sin_addr.s_addr);
        if ((a & 0xFFC00000u) == 0x64400000u) continue;
        inet_ntop(AF_INET, &((struct sockaddr_in *)it->ifa_addr)->sin_addr, ips[n], 64);
        n++;
    }
    freeifaddrs(list);
    return n;
}

int main(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    signal(SIGINT, on_signal);
    signal(SIGPIPE, SIG_IGN);
    g_t0 = now_s();

    tailrtc_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.on_connected = on_connected;
    cfg.on_disconnected = on_disconnected;
    cfg.on_datachannel_open = on_open;
    cfg.on_datachannel_message = on_message;
    cfg.tailscale_only = 0;
    g_rtc = tailrtc_create(&cfg);
    if (!g_rtc) {
        fprintf(stderr, "tailrtc_create failed\n");
        return 1;
    }
    printf("Local UDP port: %u\n", (unsigned)tailrtc_local_port(g_rtc));

    char host[8][64];
    size_t host_n = local_ipv4(host, 8);
    const char *host_ptrs[8];
    for (size_t i = 0; i < host_n; i++) {
        host_ptrs[i] = host[i];
        printf("Local candidate: %s\n", host[i]);
    }
    if (host_n == 0) {
        host_ptrs[0] = "0.0.0.0";
        host_n = 1;
    }

    printf("\nPaste the offer from the web page (one line), then press Return:\n> ");
    fflush(stdout);
    static char line[65536];
    if (!fgets(line, sizeof(line), stdin)) return 1;
    line[strcspn(line, "\r\n")] = '\0';
    char *offer = b64_decode(line);
    if (!strstr(offer, "v=0")) {
        fprintf(stderr, "That doesn't look like an offer.\n");
        return 1;
    }
    /* Ask STUN only now, so the NAT mapping is fresh when the phone starts
     * checks; TailRTC's own checks keep it open from here on. */
    char ip[64] = {0};
    uint16_t port = 0;
    const char *servers[][2] = {{"stun.cloudflare.com", "3478"}, {"stun.l.google.com", "19302"}};
    int got = -1;
    for (size_t i = 0; i < 2 && got != 0; i++) {
        got = tailrtc_gather_srflx(g_rtc, servers[i][0], (uint16_t)atoi(servers[i][1]), 2500, ip, sizeof(ip), &port);
        printf("STUN %s:%s -> %s\n", servers[i][0], servers[i][1], got == 0 ? "ok" : "no answer");
    }
    if (got == 0) {
        printf("Public address (srflx): %s:%u\n", ip, (unsigned)port);
    } else {
        printf("No public address: only local candidates will be offered.\n");
    }

    static char answer[16384];
    int rc = tailrtc_handle_offer(g_rtc, offer, host_ptrs, host_n, answer, sizeof(answer));
    free(offer);
    if (rc != 0) {
        fprintf(stderr, "tailrtc_handle_offer failed: %d\n", rc);
        return 1;
    }
    g_t0 = now_s();
    char *encoded = b64_encode(answer, strlen(answer));
    printf("\nAnswer (paste this whole line into the web page):\n\n%s\n\n", encoded);
    printf("Waiting for the phone (Ctrl+C to stop)...\n");
    fflush(stdout);
    free(encoded);

    unsigned long sent = 0;
    double last_send = 0;
    while (!atomic_load(&g_stop)) {
        usleep(100 * 1000);
        if (atomic_load(&g_open) && now_s() - last_send >= 1.0) {
            last_send = now_s();
            char msg[64];
            int m = snprintf(msg, sizeof(msg), "mac:%lu", ++sent);
            tailrtc_send_datachannel(g_rtc, msg, (size_t)m);
            if (sent % 10 == 0) {
                tailrtc_stats_t st;
                tailrtc_get_stats(g_rtc, &st);
                printf("[%6.2fs] sent %lu, received %lu, RTT %.1f ms\n", now_s() - g_t0, sent,
                       (unsigned long)atomic_load(&g_received), st.rtt_ms);
                fflush(stdout);
            }
        }
    }
    printf("Stopped. Sent %lu, received %lu.\n", sent, (unsigned long)atomic_load(&g_received));
    tailrtc_destroy(g_rtc);
    return 0;
}
