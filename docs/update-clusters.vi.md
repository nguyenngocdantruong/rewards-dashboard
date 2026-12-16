# Cập nhật các cluster khác

## Chọn đúng kiểu máy

| Cách cài hiện tại | Cách cập nhật |
| --- | --- |
| Có `~/rewards-cluster/update-cluster.sh` | [Ubuntu không dùng Docker](#ubuntu) |
| Có `update-cluster.bat` | [Windows](#windows) |
| Có bot riêng và container `rewards-dashboard` | [Docker legacy](#docker-legacy) |
| Có `/etc/rewards-pool/pool.env` và service `rewards-pool-runner` | [Docker worker pool](#docker-worker-pool) |

Cập nhật dashboard legacy giữ nguyên bot, dữ liệu và lịch trên máy. Cluster vẫn gửi dữ liệu về dashboard tổng hợp của admin. **Để nhận Run của user từ Central cần dùng worker pool và cấp khóa managed riêng.** Việc cập nhật dashboard không tự chuyển tài khoản hoặc session lên Central.

Trước khi cập nhật, chờ Runs và hàng đợi trống, chọn thời điểm tránh lịch tự động. Sao lưu `.env`, thư mục dữ liệu dashboard, config và dữ liệu session. Giữ nguyên ID cluster và token đồng bộ. Không sao chép khóa từ máy chủ chính.

## Ubuntu

Với bộ cài Linux không dùng Docker, chạy bằng tài khoản đã cài đặt cluster.

```bash
cd ~/rewards-cluster
bash ./update-cluster.sh
systemctl is-active rewards-bot.service rewards-cluster-dashboard.service
```

Script lấy dashboard từ nhánh mặc định của GitHub và khởi động lại service dashboard. Cả hai dòng kiểm tra cần hiện `active`. Nếu lỗi, xem `sudo journalctl -u rewards-cluster-dashboard.service -n 60 --no-pager`.

## Windows

Trong thư mục `rewards-cluster`, chạy `update-cluster.bat`. Khi hiện thông báo cập nhật thành công, chạy `start-cluster.bat`. Updater dừng cả bot lẫn dashboard nên cần chờ bot chạy xong trước. Nếu máy có nhiều bản cài, lưu ý updater dừng tiến trình theo tiêu đề cửa sổ.

## Docker legacy

Tại thư mục repo trên máy cluster, chạy đúng file Compose và project đang dùng. Có thể kiểm tra tên file bằng lệnh sau.

```bash
docker inspect rewards-dashboard --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}'
git status --short
git pull --ff-only origin main
```

Với stack mặc định dùng `compose.yaml`, chỉ cập nhật dashboard.

```bash
docker compose -f compose.yaml up -d --build --no-deps --wait rewards-dashboard
docker compose -f compose.yaml ps rewards-dashboard
```

Nếu máy cài dashboard độc lập bằng `compose.cluster.yaml`, dùng file đó cùng tham số `--env-file` và tên project ban đầu. Nếu đang dùng image GHCR, push lên main không cập nhật tag latest. Workflow phát hành chỉ chạy khi push tag phiên bản. Dùng build từ source để nhận ngay bản main.

Sau khi cập nhật, mở **Cluster sync**, chọn **Test connection** rồi **Send snapshot now**. Vào **Central → Clusters** bằng admin để kiểm tra đúng ID cũ và thời gian đồng bộ mới. Với máy chỉ chạy legacy, dừng ở đây.

## Docker worker pool

Các lệnh dưới đây dành cho máy đã cài worker pool bằng systemd và Docker theo cấu trúc repo. Nếu máy legacy vẫn chạy bot riêng, không khởi động thêm pool cho cùng tài khoản. Xem [chuyển từ legacy sang worker pool](migrate-worker-pool.vi.md) để sao lưu và tách bộ lập lịch trước.

### Kết nối managed lần đầu

1. Admin mở [Quản trị](https://rewards.dantruong.cv/runs#admin) → **Thêm cluster**. Đặt tên, ưu tiên, VIP nếu cần. Lưu khóa hiển thị một lần.
2. Dùng `sudoedit /etc/rewards-pool/pool.env`. Giữ nguyên POOL_KEY, đường dẫn và số slot. Đặt `CENTRAL_URL=https://rewards.dantruong.cv` và `MANAGED_TOKEN` bằng khóa riêng vừa tạo. File này chỉ dành cho root. Nếu đã kết nối, giữ nguyên khóa và bỏ qua bước tạo cluster.
3. Nếu dùng Tailscale tại máy đó, đặt cùng một `PROXY_INVENTORY_TOKEN` ngẫu nhiên ít nhất 32 ký tự trong file môi trường Proxy Manager và pool của máy đó. Đảm bảo worker truy cập được proxy qua mạng `rewards-dashboard-stack`. Cập nhật riêng Proxy Manager bằng `docker compose -f compose.yaml up -d --no-deps --build --wait ts-proxy-manager`. Bản mới ngừng sửa tài khoản trong .env và restart bot từ giao diện proxy.
4. Nếu công khai web cluster, đặt sau Authentik forward auth, xóa header danh tính do client gửi và chỉ chuyển tiếp danh tính đã xác thực. Agent nhận việc qua HTTPS chiều đi. Không cần mở cổng quản trị cluster ra Internet.
5. Chế độ managed tắt lịch local và nhận tài khoản từ Central. Kiểm tra các nick và lịch ở Central trước khi chuyển. Script `migrate-central.cjs` chỉ dùng một lần cho 9 nick trên máy chính. **Không chạy lại script đó trên máy khác.** Với nick cũ của cluster khác, chuyển sang managed cần đối chiếu chủ sở hữu, quyền proxy và vị trí session riêng. Nếu cần giữ nguyên các phiên cũ, tiếp tục dùng legacy cho tới khi đã có kế hoạch chuyển dữ liệu tương ứng.

### Cập nhật code và broker

Chạy trong Bash từ thư mục gốc repo. Kiểm tra không có worker đang chạy. Nếu máy có file Compose bổ sung, giữ đúng các file đang sử dụng theo kết quả inspect.

```bash
git pull --ff-only origin main
docker inspect rewards-worker-pool-dashboard-1 --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}'
```

Với pool mặc định không có Tailscale, dùng mảng lệnh sau.

```bash
pool=(sudo docker compose --env-file /etc/rewards-pool/pool.env -f compose.pool.yaml)
```

Nếu có Proxy Manager trên cùng máy, thêm `pool+=(-f compose.pool.proxy.yaml)`. Chỉ máy chạy chung với Central mới thêm `pool+=(-f compose.pool.central-local.yaml)`. File thứ hai sử dụng mạng Docker cục bộ của Central.

```bash
"${pool[@]}" config -q &&
"${pool[@]}" build dashboard &&
"${pool[@]}" stop dashboard &&
sudo systemctl stop rewards-pool-runner &&
sudo install -m644 rewards-dashboard/lib/{runnerSocket,dockerWorker,accountVault,envCredentials}.js /opt/rewards-pool/lib/ &&
sudo systemctl start rewards-pool-runner &&
"${pool[@]}" up -d --no-deps --wait dashboard
sudo systemctl is-active rewards-pool-runner
"${pool[@]}" ps
```

Trong **Quản trị**, kiểm tra cluster Online, số slot và danh sách proxy. Cấp quyền VIP, proxy hoặc IP trực tiếp cho user cần dùng. Khi cluster cũ còn session ngoại tuyến, Central giữ nick trên máy đó. Đổi máy có thể yêu cầu đăng nhập và xác minh lại.
