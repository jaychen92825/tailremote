/*
 * The Mac's end of the China P2P test: one WebRTC session with the app's own
 * engine (TailRTC). Not part of the TailRemote app. mac.mjs starts one per
 * test, writes the phone's offer to stdin and closes it; what happens comes
 * back on stdout, one JSON object per line.
 *
 * Usage: peer [--stun host:port]... [--host ip]...
 * --host replaces the detected addresses (for tests on one machine).
 */
#include "tailrtc.h"

#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define MAX_HOSTS 8
#define MAX_STUN 4
#define CONNECT_LIMIT_S 45.0
#define TOTAL_LIMIT_S 600.0

static tailrtc_t *g_rtc;
static atomic_int g_connected, g_open, g_gone, g_stop;
static atomic_ulong g_received;

static double now_s(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

static void on_connected(void *u) { (void)u; atomic_store(&g_connected, 1); }
static void on_disconnected(void *u) { (void)u; atomic_store(&g_gone, 1); }
static void on_open(void *u, const char *label) { (void)u; (void)label; atomic_store(&g_open, 1); }
static void on_signal(int sig) { (void)sig; atomic_store(&g_stop, 1); }

/* Sends back what the phone sent, so the phone can measure the round trip. */
static void on_message(void *u, const uint8_t *data, size_t len)
{
    (void)u;
    char reply[256] = "echo:";
    size_t n = len < sizeof(reply) - 5 ? len : sizeof(reply) - 5;
    memcpy(reply + 5, data, n);
    atomic_fetch_add(&g_received, 1);
    tailrtc_send_datachannel(g_rtc, reply, n + 5);
}

static int is_tailscale_v4(uint32_t a) { return (a & 0xFFC00000u) == 0x64400000u; }

/* IPv4 addresses of this machine's real networks: no loopback, no tunnels. */
static size_t lan_addresses(char ips[][64], size_t cap)
{
    struct ifaddrs *list = NULL;
    size_t n = 0;
    if (getifaddrs(&list) != 0) return 0;
    for (struct ifaddrs *it = list; it && n < cap; it = it->ifa_next) {
        if (!it->ifa_addr || it->ifa_addr->sa_family != AF_INET) continue;
        if (!(it->ifa_flags & IFF_UP) || (it->ifa_flags & (IFF_LOOPBACK | IFF_POINTOPOINT))) continue;
        struct in_addr in = ((struct sockaddr_in *)it->ifa_addr)->sin_addr;
        uint32_t a = ntohl(in.s_addr);
        if (is_tailscale_v4(a) || (a >> 16) == 0xA9FEu) continue;
        inet_ntop(AF_INET, &in, ips[n++], 64);
    }
    freeifaddrs(list);
    return n;
}

/* The public IPv6 address connections to the internet come from, if any. */
static int internet_ipv6(char ip[64])
{
    int fd = socket(AF_INET6, SOCK_DGRAM, 0);
    if (fd < 0) return 0;
    struct sockaddr_in6 to, own;
    socklen_t len = sizeof(own);
    memset(&to, 0, sizeof(to));
    to.sin6_family = AF_INET6;
    to.sin6_port = htons(443);
    inet_pton(AF_INET6, "2606:4700:4700::1111", &to.sin6_addr);
    /* Connecting a UDP socket sends nothing; it only picks the route. */
    int ok = connect(fd, (struct sockaddr *)&to, sizeof(to)) == 0 &&
             getsockname(fd, (struct sockaddr *)&own, &len) == 0 &&
             (own.sin6_addr.s6_addr[0] & 0xE0) == 0x20 &&
             inet_ntop(AF_INET6, &own.sin6_addr, ip, 64) != NULL;
    close(fd);
    return ok;
}

static void print_json_text(const char *s)
{
    putchar('"');
    for (; *s; s++) {
        unsigned char c = (unsigned char)*s;
        if (c == '"' || c == '\\') printf("\\%c", c);
        else if (c < 0x20) printf("\\u%04x", c);
        else putchar(c);
    }
    putchar('"');
}

int main(int argc, char **argv)
{
    static char offer[64 * 1024], answer[32 * 1024];
    static char hosts[MAX_HOSTS + 1][64];
    static char names[MAX_STUN][128];
    tailrtc_stun_server_t stun[MAX_STUN];
    size_t host_n = 0, stun_n = 0;

    for (int i = 1; i + 1 < argc; i += 2) {
        if (!strcmp(argv[i], "--host") && host_n < MAX_HOSTS) {
            snprintf(hosts[host_n++], 64, "%s", argv[i + 1]);
        } else if (!strcmp(argv[i], "--stun") && stun_n < MAX_STUN) {
            snprintf(names[stun_n], sizeof(names[0]), "%s", argv[i + 1]);
            char *colon = strrchr(names[stun_n], ':');
            if (!colon) continue;
            *colon = '\0';
            stun[stun_n].host = names[stun_n];
            stun[stun_n].port = (uint16_t)atoi(colon + 1);
            stun_n++;
        }
    }
    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);
    signal(SIGPIPE, SIG_IGN);
    setvbuf(stdout, NULL, _IOLBF, 0);

    size_t got = fread(offer, 1, sizeof(offer) - 1, stdin);
    offer[got] = '\0';
    if (!strstr(offer, "v=0")) { puts("{\"e\":\"error\",\"why\":\"no offer on stdin\"}"); return 2; }

    tailrtc_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.on_connected = on_connected;
    cfg.on_disconnected = on_disconnected;
    cfg.on_datachannel_open = on_open;
    cfg.on_datachannel_message = on_message;
    cfg.mtu = 1200;
    g_rtc = tailrtc_create(&cfg);
    if (!g_rtc) { puts("{\"e\":\"error\",\"why\":\"can't create a session\"}"); return 3; }

    char ip[64] = "";
    uint16_t port = 0;
    size_t server = 0;
    if (stun_n && tailrtc_gather_srflx_any(g_rtc, stun, stun_n, 2500, ip, sizeof(ip), &port, &server) == 0)
        printf("{\"e\":\"stun\",\"server\":\"%s\",\"ip\":\"%s\",\"port\":%u}\n", stun[server].host, ip, (unsigned)port);
    else
        puts("{\"e\":\"stun\",\"server\":null}");

    if (host_n == 0) {
        host_n = lan_addresses(hosts, MAX_HOSTS);
        if (host_n == 0) snprintf(hosts[host_n++], 64, "0.0.0.0");
        if (internet_ipv6(hosts[host_n])) host_n++;
    }
    const char *ptrs[MAX_HOSTS + 1];
    for (size_t i = 0; i < host_n; i++) ptrs[i] = hosts[i];

    int rc = tailrtc_handle_offer(g_rtc, offer, ptrs, host_n, answer, sizeof(answer));
    if (rc != 0) {
        printf("{\"e\":\"error\",\"why\":\"can't answer the offer (%d)\"}\n", rc);
        tailrtc_destroy(g_rtc);
        return 4;
    }
    printf("{\"e\":\"answer\",\"sdp\":");
    print_json_text(answer);
    puts("}");

    const double t0 = now_s();
    double last = 0;
    unsigned long sent = 0;
    int said_connected = 0, said_open = 0;
    char peer[80] = "";
    while (!atomic_load(&g_stop) && !atomic_load(&g_gone)) {
        const double t = now_s() - t0;
        if (!said_connected && atomic_load(&g_connected)) {
            said_connected = 1;
            tailrtc_get_selected_peer(g_rtc, peer, sizeof(peer));
            printf("{\"e\":\"connected\",\"s\":%.2f,\"peer\":\"%s\"}\n", t, peer);
        }
        if (!said_open && atomic_load(&g_open)) {
            said_open = 1;
            printf("{\"e\":\"open\",\"s\":%.2f}\n", t);
        }
        if (said_open && t - last >= 1.0) {
            char text[160];
            last = t;
            tailrtc_get_selected_peer(g_rtc, peer, sizeof(peer));
            int n = snprintf(text, sizeof(text), "mac:%lu:got=%lu:seen=%s", ++sent, (unsigned long)atomic_load(&g_received), peer);
            tailrtc_send_datachannel(g_rtc, text, (size_t)n);
        }
        if (!said_connected && t > CONNECT_LIMIT_S) break;
        if (t > TOTAL_LIMIT_S) break;
        poll(NULL, 0, 50);
    }
    printf("{\"e\":\"end\",\"connected\":%s,\"s\":%.1f,\"sent\":%lu,\"received\":%lu}\n",
           said_connected ? "true" : "false", now_s() - t0, sent, (unsigned long)atomic_load(&g_received));
    tailrtc_destroy(g_rtc);
    return 0;
}
