/* tailrtc_gather_srflx() against a fake STUN server on 127.0.0.1, and the
 * srflx candidate line it adds to the answer. */
#include "tailrtc_internal.h"
#include "test_common.h"

#include <pthread.h>
#include <string.h>
#include <time.h>

static int g_server_sock = -1;
static uint16_t g_server_port = 0;

/* Answers one Binding request with XOR-MAPPED-ADDRESS 203.0.113.7:40000,
 * after ignoring the first one (to exercise the resend). */
static void *fake_stun(void *arg)
{
    (void)arg;
    int seen = 0;
    for (;;) {
        uint8_t buf[1500];
        struct sockaddr_storage from;
        socklen_t from_len = sizeof(from);
        ssize_t n = recvfrom(g_server_sock, buf, sizeof(buf), 0, (struct sockaddr *)&from, &from_len);
        if (n < 20) continue;
        if (tailrtc_rd_be16(buf) != 0x0001u) continue;
        if (seen++ == 0) continue;
        uint8_t resp[32];
        memset(resp, 0, sizeof(resp));
        tailrtc_wr_be16(resp, 0x0101u);
        tailrtc_wr_be16(resp + 2, 12);
        memcpy(resp + 4, buf + 4, 16); /* cookie + transaction ID */
        tailrtc_wr_be16(resp + 20, 0x0020u);
        tailrtc_wr_be16(resp + 22, 8);
        resp[25] = 0x01;
        tailrtc_wr_be16(resp + 26, (uint16_t)(40000u ^ 0x2112u));
        uint32_t addr = (203u << 24) | (0u << 16) | (113u << 8) | 7u;
        tailrtc_wr_be32(resp + 28, addr ^ 0x2112A442u);
        sendto(g_server_sock, resp, sizeof(resp), 0, (struct sockaddr *)&from, from_len);
        return NULL;
    }
}

static const char *k_offer =
    "v=0\r\n"
    "o=- 123456789 2 IN IP4 127.0.0.1\r\n"
    "s=-\r\n"
    "t=0 0\r\n"
    "a=group:BUNDLE 0 1\r\n"
    "m=video 9 UDP/TLS/RTP/SAVPF 96 102 104\r\n"
    "c=IN IP4 0.0.0.0\r\n"
    "a=rtcp:9 IN IP4 0.0.0.0\r\n"
    "a=candidate:1 1 udp 2122260223 127.0.0.1 54321 typ host generation 0\r\n"
    "a=candidate:2 1 tcp 1518280447 127.0.0.1 9 typ host tcptype active\r\n"
    "a=ice-ufrag:remufrag\r\n"
    "a=ice-pwd:remotepassword1234567890\r\n"
    "a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00\r\n"
    "a=setup:actpass\r\n"
    "a=mid:0\r\n"
    "a=recvonly\r\n"
    "a=rtcp-mux\r\n"
    "a=extmap:5 http://www.webrtc.org/experiments/rtp-hdrext/playout-delay\r\n"
    "a=rtpmap:96 VP8/90000\r\n"
    "a=rtpmap:102 H264/90000\r\n"
    "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f\r\n"
    "a=rtpmap:104 H264/90000\r\n"
    "a=fmtp:104 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032\r\n"
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
    "c=IN IP4 0.0.0.0\r\n"
    "a=mid:1\r\n"
    "a=sctp-port:5000\r\n";

int main(void)
{
    /* Answer line, straight from the generator. */
    tailrtc_sdp_offer_t offer;
    CHECK(tailrtc_sdp_parse_offer(k_offer, &offer) == 0);
    const char *host_ips[] = {"192.168.1.20"};
    tailrtc_sdp_answer_params_t ap;
    memset(&ap, 0, sizeof(ap));
    ap.offer = &offer;
    ap.local_ufrag = "locufrag";
    ap.local_pwd = "localpassword123456789012";
    ap.local_fingerprint = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
    ap.local_is_dtls_server = 1;
    ap.video_ssrc = 0x12345678u;
    ap.local_port = 50123;
    ap.host_ips = host_ips;
    ap.host_ip_count = 1;
    char answer[4096];
    CHECK(tailrtc_sdp_generate_answer(&ap, answer, sizeof(answer)) == 0);
    CHECK(strstr(answer, "typ srflx") == NULL);
    ap.srflx_ip = "203.0.113.7";
    ap.srflx_port = 40000;
    CHECK(tailrtc_sdp_generate_answer(&ap, answer, sizeof(answer)) == 0);
    CHECK(strstr(answer, " 192.168.1.20 50123 typ host") != NULL);
    CHECK(strstr(answer, "a=candidate:2 1 udp 1686052607 203.0.113.7 40000 typ srflx raddr 192.168.1.20 rport 50123 generation 0\r\n") != NULL);

    /* The STUN exchange, from the session's own socket. */
    g_server_sock = socket(AF_INET, SOCK_DGRAM, 0);
    CHECK(g_server_sock >= 0);
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    CHECK(bind(g_server_sock, (struct sockaddr *)&sa, sizeof(sa)) == 0);
    socklen_t len = sizeof(sa);
    CHECK(getsockname(g_server_sock, (struct sockaddr *)&sa, &len) == 0);
    g_server_port = ntohs(sa.sin_port);
    pthread_t thread;
    CHECK(pthread_create(&thread, NULL, fake_stun, NULL) == 0);

    tailrtc_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    tailrtc_t *rtc = tailrtc_create(&cfg);
    CHECK(rtc != NULL);
    char ip[64] = {0};
    uint16_t port = 0;
    CHECK(tailrtc_gather_srflx(rtc, "127.0.0.1", g_server_port, 2000, ip, sizeof(ip), &port) == 0);
    CHECK(strcmp(ip, "203.0.113.7") == 0);
    CHECK(port == 40000);
    pthread_join(thread, NULL);
    char peer[80] = "x";
    tailrtc_get_selected_peer(rtc, peer, sizeof(peer));
    CHECK(peer[0] == '\0');
    /* Several servers: one that never answers (bound, but nobody reads it)
     * and one that can't be looked up don't stop the one that does, and don't
     * cost their full timeout. */
    int silent = socket(AF_INET, SOCK_DGRAM, 0);
    CHECK(silent >= 0);
    struct sockaddr_in quiet;
    memset(&quiet, 0, sizeof(quiet));
    quiet.sin_family = AF_INET;
    quiet.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    CHECK(bind(silent, (struct sockaddr *)&quiet, sizeof(quiet)) == 0);
    len = sizeof(quiet);
    CHECK(getsockname(silent, (struct sockaddr *)&quiet, &len) == 0);
    CHECK(pthread_create(&thread, NULL, fake_stun, NULL) == 0);
    tailrtc_stun_server_t servers[] = {
        {"", 3478}, {"127.0.0.1", ntohs(quiet.sin_port)}, {"127.0.0.1", g_server_port}};
    size_t answered = 99;
    memset(ip, 0, sizeof(ip));
    struct timespec before, after;
    clock_gettime(CLOCK_MONOTONIC, &before);
    CHECK(tailrtc_gather_srflx_any(rtc, servers, 3, 3000, ip, sizeof(ip), &port, &answered) == 0);
    clock_gettime(CLOCK_MONOTONIC, &after);
    CHECK(answered == 2);
    CHECK(strcmp(ip, "203.0.113.7") == 0);
    CHECK((after.tv_sec - before.tv_sec) * 1000 + (after.tv_nsec - before.tv_nsec) / 1000000 < 1500);
    pthread_join(thread, NULL);
    /* None answers: gives up at the time limit. */
    CHECK(tailrtc_gather_srflx_any(rtc, &servers[1], 1, 200, NULL, 0, NULL, NULL) < 0);
    CHECK(tailrtc_gather_srflx_any(rtc, NULL, 0, 200, NULL, 0, NULL, NULL) < 0);
    close(silent);
    /* Bad input fails without touching the network. */
    CHECK(tailrtc_gather_srflx(rtc, "", 3478, 100, NULL, 0, NULL) < 0);
    tailrtc_destroy(rtc);
    close(g_server_sock);
    printf("test_srflx: ok\n");
    return 0;
}
