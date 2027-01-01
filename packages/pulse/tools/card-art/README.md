# A9 晶中秘境卡面生成工具

这是一次性离线工具。网页和 Mini 直接使用随项目保存的静态图片。运行应用或执行常规发布构建时无需 Python 或 Go。

`foil/crystal.webp` 是 1122 × 1402 的原始单帧 VP8 图集。上排为 T4 和 T5，下排为 T1、T2、T3。冲关首页只需下排 `deal.webp`。开启动画中的稀有卡和三倍以上屏幕继续使用 `rare.webp`。两张图沿用原图的尺寸、ICC 颜色配置和 `box-film/plate.js` 中的取样位置。

## 只核对随项目提交的图像

需要 Python 3 和带 WebP 支持的 Pillow。下面的命令在 `packages/pulse` 目录执行。按本地实际位置指定工具目录。

```sh
tool=./tools/card-art
python3 "$tool/generate.py" foil/crystal.webp foil --verify
```

程序核对原图和两个文件的 SHA-256、尺寸、颜色配置、单帧 RGB 格式及保留区域每一个像素。任何一项不一致即退出。

## 在新目录重新生成

额外使用 Go 1.25 或更新版本和本机现有的 `golang.org/x/image@v0.39.0` 源码。已用 Go 1.26.9、Python 3.9 和 Pillow 11.3.0 在 arm64 macOS 验证。生成器不联网。可用 `--go` 和 `--image-root` 分别指定 Go 可执行文件和含有 `vp8` 目录的 x/image 模块根目录。

```sh
python3 "$tool/generate.py" foil/crystal.webp ./card-art-check \
  --go "$(command -v go)" \
  --image-root "$HOME/go/pkg/mod/golang.org/x/image@v0.39.0"
cmp foil/deal.webp ./card-art-check/deal.webp
cmp foil/rare.webp ./card-art-check/rare.webp
```

目标目录必须尚不存在。程序校验本地 Go 解码器源码摘要后，将解码器和 BSD 许可证复制至临时目录。它只在临时副本记录布尔编码决策、分块边界和滤波前的样本。Go 编译缓存也位于临时目录。只有重新解码并核对通过才会写出两张图。原始图集、现有输出和已安装的 Go 模块保持不变。

## 图像与边界

下表从第零行起计，包含两端。逐像素核验覆盖整行 1122 像素。额外保留四周至少 10 像素，用于边缘采样。

| 文件 | 使用的层级 | 卡面完整区间 | 与原图解码相同的行 | 字节 |
| --- | --- | --- | --- | ---: |
| deal.webp | T1、T2、T3 | 819–1367 | 799–1391 | 144656 |
| rare.webp | T4、T5 | 31–787 | 0–798 | 221714 |

冲关卡面首开相比 360192 字节的整图少 215536 字节，约 59.8%。两张都需使用时合计 366370 字节，较原图多 6178 字节。该比较只含图像文件。

保留区域直接复用原图的预测模式、分段和量化系数。图集上半部与下半部的预测相关，直接裁切再重编码会改变像素。生成器在下排开始前重建一行过渡块，将最后一行预测样本恢复为原始亮度与色度，再通过 VP8 概率模型重排码流。无用区域用跳过残差的宏块表示。

保留完整取样窗口，包括被底部文字遮住的图案，避免抗锯齿圆角漏色。使用区域之外的行与原图不同。修改取样位置、光学采样范围或导出整幅图片时，请先核对原始图集。更换原图需重新审查尺寸、分段、量化和取样边界。入口只接受本版原图，避免对其他素材误用参数。

## 单档高清详情

在不超过三倍的屏幕，详情根据卡面等级只取一份原始分辨率的素材。两份单图保持原尺寸及坐标，分别为 110450 与 116776 字节。两个等级都放大时，较双卡原图多一次请求及 5512 字节。更高密度屏幕的小卡和大图均使用 rare.webp，不再取单图。播放器按需使用 deal 和 rare，兼容旧页面的整图回退。

使用与上文相同的本机 Go 环境运行。sides.go 按宏块重放解码决策，重建 T5 左侧边界所依赖的亮度和色度，保留目标卡的原始系数。每份只保证相应等级的窗口和四边至少 10 源像素与原图完全相同。不可将单图传给另一档卡面。

```sh
python3 -B tools/card-art/sides.py foil/rare.webp foil --verify
python3 -B tools/card-art/sides.py foil/rare.webp ./detail-check --go "$(command -v go)"
cmp foil/rare-t4.webp ./detail-check/rare-t4.webp
cmp foil/rare-t5.webp ./detail-check/rare-t5.webp
```

## 小卡

从原图的两个独立窗口各做一次 Lanczos3 缩放，左右并排。每档按最大的 72 × 100 CSS 像素生成，避免再次按小数坐标取样。颜色配置、文字、遮罩和圆角保留。仅指定的小卡容器使用这个布局。修改 CSS 卡宽或取样位置时，需要同时检查这些图。

| 资源 | 单卡像素 | AVIF 字节 | WebP 字节 |
| --- | --- | ---: | ---: |
| rare-2x | 144 × 200 | 50640 | 84592 |
| rare-3x | 216 × 300 | 97281 | 166692 |

支持带类型的 image-set 时优先 AVIF，质量 98、4:4:4。WebP 无损保留缩放后的 RGB，作为旧引擎的兼容路径。AVIF 有编码误差，需在两种引擎复测边缘和颜色。大图不使用上述缩放文件。

在 packages/pulse 下执行。脚本使用现有 .github/ci-tools 的 Miniflare 所依赖的 sharp，不联网。生成环境为 Node 24、sharp 0.35.2、libvips 8.18.3。

```sh
node tools/card-art/compact.mjs --verify
node tools/card-art/compact.mjs ./compact-check
```

脚本核对源和输出摘要、尺寸、通道、帧数、ICC、WebP 全部 RGB 样本及 AVIF 误差。重建需要一个尚不存在的输出目录。更换源图或编解码器时需重新核对生成结果和浏览器画面。
