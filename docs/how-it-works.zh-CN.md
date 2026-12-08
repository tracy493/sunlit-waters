# 日光入水：从 GlassLight 到圆鱼缸

## 打开预览

在仓库根目录运行 `node serve.mjs`，然后打开 `http://127.0.0.1:8327/`。需要 WebGL 2。网页直接读取已生成的鱼动画和贴图，运行时不依赖 CDN、Sketchfab 或 Three.js。如需重新烘焙模型，请见根目录 README 的 Optional asset rebuild。

拖桌面可以绕缸观察，拖鱼缸会晃水，点击缸身或点「点一滴水」会产生涟漪。滑杆调整太阳方位和高度。「切换视角」循环三个机位；「暂停」可以先停住鱼和水，再换机位比较同一时刻的倒影。

## 原版按执行顺序拆解

参考 [GlassLight 固定提交](https://github.com/Aureliengmz/glasslight/blob/8cb7f4c6acc88a6aab47f5049f2c453f99a068c6/index.html)。原版是一个 HTML 里的原生 WebGL 2，不是 Three.js。以下行号指原版。

1. [初始化设备与纹理](https://github.com/Aureliengmz/glasslight/blob/8cb7f4c6acc88a6aab47f5049f2c453f99a068c6/index.html#L713)：编译着色器；为水模拟、光照图、主画面和泛光分配纹理。如果半浮点帧缓冲不可用，水面改用程序波，光照改用低动态范围保存。
2. [描述容器与介质](https://github.com/Aureliengmz/glasslight/blob/8cb7f4c6acc88a6aab47f5049f2c453f99a068c6/index.html#L106)：内外锥壁都是 `r(y)=a+by`。`hitCone` 解二次方程，`nextEvent` 在两层壁、杯底、杯口、水面、桌面中选择最近交点；`iface` 确定下一种介质和法线。经过开口时不会撞到一块虚构的玻璃盖。
3. [推进水面](https://github.com/Aureliengmz/glasslight/blob/8cb7f4c6acc88a6aab47f5049f2c453f99a068c6/index.html#L268)：在圆形网格里用附近四个像素的高度推进波动。RGBA 分别存高度、速度、两个方向的坡度。两张纹理轮流读写，`waterS` 再叠加整体倾斜和边缘弯月面。水的坡度既供相机折射，也供阳光焦散使用。
4. [追太阳光](https://github.com/Aureliengmz/glasslight/blob/8cb7f4c6acc88a6aab47f5049f2c453f99a068c6/index.html#L988)：先计算桌面的直射光和容器遮挡。再把一张太阳光采样网格逐顶点穿过玻璃和水并投到桌面。网格在桌面压得越密，累加光能越集中。RGB 三次使用稍不同的折射率，另加一趟玻璃反射，最后模糊以近似有限大小的太阳。
5. [追相机视线](https://github.com/Aureliengmz/glasslight/blob/8cb7f4c6acc88a6aab47f5049f2c453f99a068c6/index.html#L521)：从每个屏幕像素发一条射线。每次交界处分出近似的环境反射，并沿主折射线继续；全反射时改走反射方向。射线若到桌面，就读取上一步的桌面光照图并结合程序木纹着色。转相机主要改变反光和透视；调太阳才会移动直射阴影及焦散。
6. [合成最终画面](https://github.com/Aureliengmz/glasslight/blob/8cb7f4c6acc88a6aab47f5049f2c453f99a068c6/index.html#L1026)：从高动态范围画面提取亮部做多层泛光，随后做色调映射、边缘抗锯齿、暗角和细颗粒。`frame` 串起状态更新 → 水 → 桌面光照 → 相机与后期。

## 鱼缸改了哪些部分

- `bowl.js`：`hitBowl` 用两个同轴、被缸口与缸底截断的椭球替换内外锥壁。透明壳厚度为近似值。CPU 拾取、水面半径、缸壁法线、太阳采样范围也随轮廓同步，不只改外观。
- `bake-fish.mjs`：从 Picasty 的 GLB 读取 `Swim_Slow` 的活动片段，烘焙带蒙皮的顶点和法线，首尾混合为循环。同时把涵盖所有姿态的三角形包围盒编成 BVH，加速相交测试。鱼使用原始颜色贴图；高光和鳍透光在本版采用简化着色。
- `bowl.js`：相机光线进入水后，`meshFish` 用折射后的原点和方向求两条鱼的实际三角形交点。如果先撞到鱼，就返回鱼的贴图颜色；否则继续追缸壁和桌面。这不是贴在玻璃上的透明图层。
- 两条鱼各自有位置、航向、大小与摆尾相位。浅层游动偶尔注入小水波。它不是流体动力学鱼体耦合；桌面的完整光线计算也不追踪鱼造成的细小阴影。
- 原版 MIT 许可见 `LICENSE`；金鱼素材及派生数据署名见 `assets/CREDITS.md`。
