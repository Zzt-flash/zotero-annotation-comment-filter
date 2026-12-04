<div align="center">

# Annotation Comment Filter

**条目列表里只留下写了批注的注释** · Show only annotations that have a comment

[![Zotero](https://img.shields.io/badge/Zotero-7%20%7C%209%20%7C%2010-green?style=flat-square&logo=zotero&logoColor=CC2936)](https://www.zotero.org)
[![Release](https://img.shields.io/github/v/release/Zzt-flash/zotero-annotation-comment-filter?style=flat-square)](https://github.com/Zzt-flash/zotero-annotation-comment-filter/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Zzt-flash/zotero-annotation-comment-filter/latest/total?style=flat-square)](https://github.com/Zzt-flash/zotero-annotation-comment-filter/releases)
[![License](https://img.shields.io/github/license/Zzt-flash/zotero-annotation-comment-filter?style=flat-square)](./LICENSE)

</div>

LLM 插件、翻译插件、MinerU 会给一篇 PDF 打上几十条高亮，真正写了批注的只有一两条 —— 展开附件，条目列表就全是噪音。

这个插件让**只有带 comment 的注释出现在列表里**：

| 开关 | 注释总数 | 列表里看到 |
| :--: | :--: | :--: |
| 开 | 42 | **1** |
| 关 | 42 | 42 |

## ✨ 功能

- 只显示**有批注**的注释；空高亮、下划线、纯文字、选区图都不进列表
- 没有可用注释的附件，不再显示成「能展开、展开是空」的空壳
- `<p></p>`、`&nbsp;`、纯空白都算「没批注」，写了又删的不会漏
- PDF 里的高亮、注释数据、`从注释创建笔记`、导出全部不受影响 —— 只是不显示，什么都没删
- 开关在 `视图 → 只显示有批注的注释`，切换立即生效，无需重启

## 👋 安装

1. 下载 [`zotero-annotation-comment-filter.xpi`](https://github.com/Zzt-flash/zotero-annotation-comment-filter/releases/latest)
2. `工具` → `插件` → 齿轮 → **从文件安装插件**，选中该文件
3. 装好即生效，`视图` 菜单里已勾选

> Firefox 下载 `.xpi` 时请右键「另存为」。

## ⚙️ 设置

| 位置 | 说明 |
| --- | --- |
| `视图 → 只显示有批注的注释` | 勾选开启（默认），取消即恢复原样 |
| `extensions.annotation-comment-filter.enabled` | 同一开关的首选项，可在 `设置 → 高级 → 编辑器` 中修改 |

## ⚠️ 说明

- 只作用于**条目列表**（中间那栏）；阅读器左侧的「注释」侧栏仍显示全部
- 新划的高亮要先写批注，才会出现在列表里
- 卸载插件或取消勾选后一切恢复原样：不写数据库、不改 PDF

<details>
<summary>🔧 原理</summary>

Zotero 10 的条目列表是 React 树，附件下的注释子行全部来自：

```js
// chrome/content/zotero/itemTreeRow.js
FileItemTreeRow.prototype.getChildItems()   // → this.ref.getAnnotations()
```

插件只给这一个原型方法（外加 `isContainerEmpty()`）套一层过滤，因此动的只有列表渲染。每个主窗口有独立的模块加载器，补丁按窗口打；菜单项注入在 `#menu_viewPopup` 中 Zotero 自己的 `隐藏不匹配搜索的注释` 之后。

</details>

## 🛠 开发

```bash
python3 build_xpi.py    # -> zotero-annotation-comment-filter.xpi
```

源码只有两个文件：`manifest.json` + `bootstrap.js`。

## 📄 许可

[AGPL-3.0](./LICENSE)
