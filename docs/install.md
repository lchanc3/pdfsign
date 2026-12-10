# 安裝與設定

## Proxmox VE

在 PVE 節點的 shell 執行，建立 Debian 13 的 LXC 容器並裝好服務，完成後印出網址、容器編號和 root 密碼：

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/lchanc3/pdfsign/main/pve-install.sh)"
```

### 自訂參數

若要指定容器編號、記憶體或網路，請把變數加在指令前面：

```bash
CTID=201 \
RAM=2048 \
IPV4=10.0.0.50/24 \
GATEWAY=10.0.0.1 \
bash -c "$(curl -fsSL https://raw.githubusercontent.com/lchanc3/pdfsign/main/pve-install.sh)"
```

| 變數 | 預設 | 說明 |
|---|---|---|
| `CTID` | 下一個可用編號 | 容器編號 |
| `CT_HOSTNAME` | `pdfsign` | 主機名稱 |
| `DISK` / `CORES` / `RAM` | `8` / `1` / `1024` | 磁碟 GiB、核心數、記憶體 MB |
| `BRIDGE` / `IPV4` / `GATEWAY` | `vmbr0` / `dhcp` / — | 網路 |
| `STORAGE` / `TEMPLATE_STORAGE` | 自動偵測 | 容器磁碟、template 放哪個儲存 |
| `PORT` | `80` | 服務 port |
| `PASSWORD` | 隨機 | 容器 root 密碼 |
| `PDFSIGN_PLUGINS` | `all` | 要裝的外掛，見[外掛](#外掛) |
| `REPO` / `REF` | `lchanc3/pdfsign` / `main` | 從哪個 repo、分支或 tag 抓程式 |
| `VERBOSE` | `0` | `1` 顯示完整安裝過程 |

## Debian / Ubuntu

```bash
git clone https://github.com/lchanc3/pdfsign.git && cd pdfsign
sudo bash install.sh
```

裝好字型、venv 和 systemd 服務 `pdfsign`，程式放在 `/opt/pdfsign`。

| 變數 | 預設 | 說明 |
|---|---|---|
| `PDFSIGN_DIR` | `/opt/pdfsign` | 安裝位置 |
| `PDFSIGN_PORT` | `80`，重裝時沿用原本的 | 服務 port |
| `PDFSIGN_PLUGINS` | `all` | 要裝的外掛，見[外掛](#外掛) |
| `VERBOSE` | `0` | `1` 顯示完整安裝過程 |

## Docker

```bash
docker compose -f docker/docker-compose.yml up -d --build
```

服務在 port 80，換 port 在前面加 `PORT=8080`。

外掛全部包在映像檔裡。要改規則檔又不想重新 build，把 `docker-compose.yml` 裡掛載 `../plugins` 的那行打開。

## 手動執行

```bash
sudo apt install fontconfig fonts-cns11643-kai fonts-liberation && fc-cache -f
python3 -m venv venv
./venv/bin/pip install -r requirements.txt
PDFSIGN_PORT=8080 ./venv/bin/python pdfsign.py
```

程式旁邊 `plugins/` 裡的外掛會自動載入。

## 外掛

| 外掛 | 功能 |
|---|---|
| `formfill` | [填表模式](formfill.md) |
| `retype` | [修正原文](retype.md) |

`PDFSIGN_PLUGINS` 決定裝哪些：

```bash
sudo bash install.sh                               # 全部（預設）
sudo PDFSIGN_PLUGINS=formfill bash install.sh      # 只裝 formfill
sudo PDFSIGN_PLUGINS=none bash install.sh          # 不裝
```

移除外掛：

```bash
sudo rm /opt/pdfsign/plugins/retype.py && sudo systemctl restart pdfsign
```

## 更新

Proxmox VE（在 PVE 節點的 shell 執行，`CTID` 換成你的容器編號）：

```bash
CTID=201 bash -c "$(curl -fsSL https://raw.githubusercontent.com/lchanc3/pdfsign/main/pve-update.sh)"
```

Debian / Ubuntu：

```bash
cd pdfsign && git pull && sudo bash install.sh
```

port 沿用原本的設定，改過的規則檔不會被覆蓋。

## 服務管理

```bash
systemctl status pdfsign
systemctl restart pdfsign
journalctl -u pdfsign -n 50
```

## 環境變數

服務執行時讀取的設定（`install.sh` 寫在 `/etc/systemd/system/pdfsign.service`）：

| 變數 | 預設 | 說明 |
|---|---|---|
| `PDFSIGN_PORT` | `80` | 監聽的 port |
| `PDFSIGN_FONT` | 自動尋找 | 中文字型檔，見[字型](fonts.md) |
| `PDFSIGN_LATIN_FONT` | 自動尋找 | 英數字型檔，空字串則英數退回楷體 |
| `PDFSIGN_WORK_DIR` | `/var/lib/pdfsign` | 上傳檔的暫存目錄 |
| `PDFSIGN_TTL_DAYS` | `7` | 暫存檔保留天數 |
| `PDFSIGN_PLUGIN_DIR` | 程式旁的 `plugins/` | 外掛目錄 |
| `PDFSIGN_RENDER_SLOTS` | `1` | 同時算幾頁預覽圖，一般不用改 |
