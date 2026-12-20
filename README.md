# 山东高考作文助手 · 云端版（Render 免费托管）

部署：Render Blueprint（读取 `render.yaml`，免费 Free 套餐，新加坡节点），构建命令 `pip install -r requirements.txt`，启动命令 `python app.py`（监听 `$PORT`）。

运行所需文件：
- `app.py`、`rag.py`、`templates/`、`static/`、`requirements.txt`
- `data/corpus.jsonl`（知识库）、`data/index_cache.pkl`（检索索引缓存，启动秒加载）
- `render.yaml`（Render 蓝图配置）

每位访问者在自己的浏览器「设置」里填自己的 DeepSeek API Key（存 localStorage，服务器不保存）。
