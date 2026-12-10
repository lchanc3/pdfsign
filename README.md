# pdfsign

在 PDF 上蓋上可以選取、搜尋的向量文字。

## 快速開始

Proxmox VE（在 PVE 節點的 shell 執行，會建立 LXC 容器並裝好）：

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/lchanc3/pdfsign/main/pve-install.sh)"
```

Debian / Ubuntu：

```bash
git clone https://github.com/lchanc3/pdfsign.git && cd pdfsign
sudo bash install.sh
```

Docker：

```bash
docker compose -f docker/docker-compose.yml up -d --build
```

預設會裝上全部外掛。參數、更新與其他安裝方式見 [docs/install.md](docs/install.md)。

## 功能

- 簽名戳章（姓名＋日期）與自由文字，可拖曳、對齊、調整大小
- 中文用楷體，英數用 Liberation Serif（字寬同 Times New Roman），只嵌入用到的字
- [填表模式](docs/formfill.md)：找出表格裡「年 月 日 時 分」的空格，填入現在時間
- [修正原文](docs/retype.md)：改掉 PDF 上原本印好的字

## 文件

- [安裝與設定](docs/install.md)
- [使用方式](docs/usage.md)
- [字型](docs/fonts.md)
- [填表模式](docs/formfill.md)
- [修正原文](docs/retype.md)