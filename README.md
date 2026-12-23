# mapSyncer

把 L4D2List 地图库里的地图装到求生之路 2 专用服务器上。选好要的地图，按一次回车就会下载、更新、删除，让服务器和选择的一致。

安装时会去掉专用服务器用不到的贴图、声音和地图源文件，一张地图有几个 VPK 时合成一个。

## 安装

需要 Linux 和 Node.js 22.2 以上。放在服务器目录里，和 `left4dead2` 同级：

```sh
git clone https://github.com/Rainscall/mapSyncer
cd mapSyncer
npm ci
node index.js
```

地图装在 `left4dead2/addons/workshop`。服务器在别的位置时，改 `config.js` 里的 `mapPath`，或者用环境变量：

| 环境变量 | 作用 |
|---|---|
| `MAPSYNCER_MAP_PATH` | 地图装到哪个目录 |
| `MAPSYNCER_METADATA` | 安装记录存在哪个文件。一份程序给几个服务器用时，每个服务器要用不同的文件 |
| `MAPSYNCER_API` | L4D2List 后端的地址 |

## 使用

| 按键 | 作用 |
|---|---|
| 上下键、PageUp / PageDown | 移动 |
| 空格 | 选择或取消 |
| `/` | 搜索名字或拼音，回车结束，Esc 清空 |
| `a` | 全选或取消当前列出的地图。先搜索再按，就只管搜到的 |
| Tab | 切换：全部、已选、待处理、已下架 |
| 回车 | 确认并开始同步，也可以只保存选择 |
| `n` | 换下载节点，默认按所在地区自动选 |
| `c` | 取消选择所有已经下架的地图 |
| `e` | 导出已选地图的名单 |
| `q`、Esc | 退出 |

也可以用鼠标：点地图就是选择或取消，滚轮翻页，上面的筛选、搜索、节点和底部的按钮都能点。

- 要选中屏幕上的文字，按住 Shift 再拖（macOS 的 iTerm2 是 Option）。
- 在 tmux 里要先开启鼠标：`tmux set -g mouse on`。

- **取消选择**的地图，同步时会删除文件。
- **已下架**的地图不会自动删除，不想要了再按 `c`。
- **同步中按 Esc** 可以停止，没下完的下次接着下。
- **某张失败**时会跳过，旧版本还在，再同步一次就会重试。

## 从 1.x 升级

```sh
git pull
npm ci
node index.js
```

- 安装记录会自动转换，装好的地图不用重新下载。旧的记录备份在 `metadata/metadata.v1.json`。
- 第一次同步会检查以前装的地图，没压缩成的直接在本地补上。
- 改过 `config.js` 的话，`git pull` 前先记下 `mapPath`，升级后再填回去。
