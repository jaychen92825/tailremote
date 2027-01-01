# 国内直连测试（MQTT 牵线 + WebRTC 直连）

单独的小测试，不是 TailRemote 的一部分：不改 App、不改信令服务、不动已有的配对。
要回答一个问题：中国大陆的手机，能不能靠一台公共 MQTT 服务器找到新加坡的 Mac，
然后两边直接连上？

- **牵线**：几台不用注册的公共 MQTT 服务器：EMQ 的 `broker-cn.emqx.io` 和 `broker.emqx.io`，
  加上 HiveMQ、Mosquitto、Eclipse 的。手机把每台都试一遍，都走 WSS。
  **没有一台确定在中国大陆。** EMQ 2021 年的文章说 `broker-cn` 在腾讯云上海，
  但 2027-01-01 从新加坡查，它和 `broker.emqx.io` 是爱尔兰的同一台机器。
  所以“国内手机能不能连上它们”正是要测的事，Mac 通过不代表手机能通。
- **不会错过**：同一个域名在不同地方可能指向不同的机器，机器之间可能不传消息。
  Mac 会替国内的网络查一次域名（问阿里和 Google 的公共 DNS，只发服务器的域名），
  查到的每台 EMQ 机器都去等。
- **对比 Cloudflare**：同一次测试里，手机也用我们现在的信令网址（多半是 workers.dev）找 Mac，
  再打开几个用普通域名的 Cloudflare 网站。据说国内连不上的是 `workers.dev` 这个域名，
  不是 Cloudflare 本身；换成自己的域名够不够，看这里。几项各测各的，一项不通不影响别的，
  只要有一条路能牵线就继续测直连。Mac 用测试自己的身份登录信令服务器，不动已有配对，也不改服务器。
- **直连**：手机是浏览器的 WebRTC，Mac 是 App 用的同一个 TailRTC（`peer.c`）。
  只有 STUN，没有 TURN，也会去掉 Tailscale 地址，所以打通就是真的直连。
- **测试页**：一个自带全部代码的 HTML 文件，用微信或邮件发过去打开。
  在国内不用下载任何网页，也不靠 workers.dev。

## 先查 Mac 能不能用这些服务器

在 Mac 上（需要 Node 22 以上）：

```sh
node tools/cn-p2p-test/mac.mjs --check
```

依次查域名、TLS 证书、MQTT 登录，再给自己发一条加密消息看收不收得到。
结论写“通过”或“不通过”，后面列出 EMQ 有哪些机器、互相传不传消息。
不用编译，也不会留下文件。

## 正式测

1. Mac 上运行，窗口别关：

   ```sh
   caffeinate -i node tools/cn-p2p-test/mac.mjs
   ```

   现在用的信令网址会从这台 Mac 的 TailRemote 设置里读；没读到就加 `--signal https://你的信令网址`。
   第一次会编译 `out/peer`，要用 `tailrtc/.deps/mbedtls-min`（编译过 App 就有；
   没有就先运行 `tailrtc/scripts/build_mbedtls_min.sh`）。
2. 它会生成 `out/TailRemote国内测试.html`，把这个文件发给手机。
3. **先在新加坡自己试一次**：安卓手机关掉 Wi-Fi 和 Tailscale，用 Chrome 打开文件，
   点“我在用流量”。这里不通就不用麻烦国内的人。
4. 再发给人在大陆的人：安卓手机，关 VPN，连 Wi-Fi 点一次，只用流量再点一次。
   必须是大陆的网络；新加坡的卡在国内漫游，流量会绕回新加坡，不算数。

iPhone 不行：直接打开 HTML 文件时只是预览，里面的程序不运行。

## 看结果

手机上和 Mac 窗口里都会写，也存在 `out/results/`。

| 卡在哪 | 意思 | 下一步 |
| --- | --- | --- |
| 打开测试页 | 浏览器不支持，或文件打不开 | 换 Chrome 或 Edge |
| 牵线 | 公共消息服务器和现在的 Cloudflare 都用不了 | 换牵线的服务器 |
| 找到 Mac | 手机能牵线，但没碰到 Mac | 看 Mac 窗口还开着吗；开着就是两边分在不互通的机器上 |
| 直连 | 找到了 Mac，但两边网络打不通 | 这种网络要中转（TURN） |
| 双向传数据 | 通了但传不稳 | 多半也要中转 |
| 成功 | 公网直连 | 记下往返时间 |

第二行“牵线对比”把三样放在一起：

- `workers.dev` 不通、普通域名的 Cloudflare 通：给现在的服务器换个自己的域名多半就够，不需要 MQTT。
- 两样都通：现在的就能用，不需要 MQTT。
- 两样都不通、公共消息服务器通：才有理由用 MQTT。

普通域名那几个只是别人的网站（npm、unpkg、Cloudflare 官网），只测了网页打不打得开，
没测 WebSocket，所以只能当作参考。“对照：Google”在大陆的网络上应该打不开，
打得开就说明手机开着 VPN 或不在大陆的网络，那次不算。

“查公网地址”一栏只是参考：哪些 STUN 服务器在国内有回应，正式版可以照着换。

## 安全

公共服务器上谁都能看、谁都能发，所以：

- 频道名随机；内容用 AES-256-GCM 加密，密钥只在 Mac 和测试页文件里，不经过服务器；
- 里面的 offer 和 answer 还有 P-256 签名，和 App 用同样的格式，绑定了 DTLS 指纹，
  拿到测试页的人也冒充不了 Mac；
- 超过 5 分钟的、重复的、伪造的消息都丢掉，太多也丢；不发保留消息。
- 有人狂发垃圾可能让测试暂时连不上，这一点公共服务器上挡不住。

拿到测试页文件的人能连上这个测试程序，但它只会来回传几个数字，碰不到 Mac 的画面和文件。
文件 7 天后作废，`--new` 马上换一套。`out/` 不进 git。

## 测试

```sh
node --test tools/cn-p2p-test/test/unit.test.mjs
tools/cn-p2p-test/build-peer.sh && node --test tools/cn-p2p-test/test/browser.test.mjs
```

第二个用真的 Chrome 打开测试页，连本机的小 MQTT 服务器、本机跑的信令服务器和真的 TailRTC，
也查每种失败是不是报在对的那一步。
