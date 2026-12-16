# Cluster Installers (No Docker)

Cài đặt nhanh toàn bộ **Bot Engine** (`Microsoft-Rewards-Script v4.3.2`) và **Cluster Dashboard** (`rewards-dashboard`) không cần Docker, tự động bỏ qua (auto-skip) các thành phần đã có sẵn.

[Cách cập nhật cluster đã cài và phân biệt legacy với managed](../docs/update-clusters.vi.md)

---

## 1. Ubuntu / Debian (1 lệnh, tự chạy khi khởi động máy bằng `systemd`)

Chạy trực tiếp trên máy Ubuntu (chỉ cần có sẵn `git` hoặc `curl`):

```bash
curl -fsSL https://raw.githubusercontent.com/nguyenngocdantruong/rewards-dashboard/main/cluster-installer/install-cluster-ubuntu.sh | bash
```

Hoặc tải về rồi chạy:

```bash
git clone --depth 1 --filter=blob:none --sparse https://github.com/nguyenngocdantruong/rewards-dashboard.git
cd rewards-dashboard && git sparse-checkout set cluster-installer
bash cluster-installer/install-cluster-ubuntu.sh
```

- Tự động cài đặt vào `~/rewards-cluster` (tự skip Node 24, bot source, `node_modules`, `dist`, Chromium, `.env` nếu đã có).
- Tự tạo và bật 2 service `systemd` (`rewards-bot.service` và `rewards-cluster-dashboard.service`) với `Restart=always` và `enable` sẵn để tự khởi động cùng Ubuntu.
- Quản lý nhanh:
  - Xem trạng thái: `sudo systemctl status rewards-bot rewards-cluster-dashboard`
  - Xem log: `journalctl -u rewards-bot -f` / `journalctl -u rewards-cluster-dashboard -f`
  - Cập nhật Dashboard: `~/rewards-cluster/update-cluster.sh`

---

## 2. Windows 10/11 (1 file `.bat`, không cần Git, không cần Docker)

1. Tải file [`install-cluster.bat`](./install-cluster.bat) về máy Windows.
2. Nhấp đúp chạy `install-cluster.bat` (không cần quyền Admin).
3. Nhấn `Enter` để dùng giá trị mặc định (hoặc nhập tên cluster / port tùy ý).
4. Sau khi xong, vào thư mục `rewards-cluster\` và chạy:
   - `start-cluster.bat` — khởi chạy Bot Engine + Cluster Dashboard và tự mở trình duyệt.
   - `stop-cluster.bat` — tắt cả 2 tiến trình.
   - `update-cluster.bat` — cập nhật Cluster Dashboard bản mới nhất từ GitHub (giữ nguyên `.env` và `data/`).
