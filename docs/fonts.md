# 字型

中文與全形標點用楷體，英數與半形標點用 Liberation Serif。PDF 只嵌入用到的字。

## 中文

依序尋找：

```
/usr/share/fonts/truetype/cns11643/TW-Kai-98_1.ttf
/usr/share/fonts/truetype/cns11643/TW-Kai-Plus-98_1.ttf
/usr/share/fonts/truetype/custom/kaiu.ttf
```

安裝腳本會裝 TW-Kai（`fonts-cns11643-kai`）。\
改用其他字型：`PDFSIGN_FONT=/path/to/font.ttf`

## 英數

依序尋找：

```
/usr/share/fonts/truetype/liberation2/LiberationSerif-Regular.ttf
/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf
```

改用其他字型：`PDFSIGN_LATIN_FONT=/path/to/font.ttf`。\
找不到字型，或這個變數設成空字串時，英數將退回使用楷體。

## 授權

TW-Kai：教育部公開授權。Liberation Serif：SIL Open Font License。
