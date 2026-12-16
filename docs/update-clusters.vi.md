# Cập nhật các cluster khác

## Cập nhật dashboard cluster và bot trên máy từ xa

Chạy trong thư mục repo của **từng máy cluster**. Dashboard cluster được build từ `rewards-dashboard/`. Bot dùng image có sẵn `ghcr.io/thenetsky/microsoft-rewards-script:4.3.2`. Đây là phiên bản được ghim trong repo. Bản sửa lỗi webhook nằm trong dashboard cluster. Các lệnh dưới đây không build hoặc chạy `reward-dashboard-back` (Central).

Trên máy đã kết nối Central, vào **Quản trị → Cluster → Sửa** trên [Central](https://rewards.dantruong.cv/runs#admin), bật **Tạm ngừng nhận nick mới** cho riêng máy đó. Chờ các nick đang chạy xong và kiểm tra cả hàng đợi. Sao lưu cấu hình và dữ liệu trước khi cập nhật.

```bash
git status --short
git pull --ff-only origin main
sudo docker ps --format '{{.Names}}  {{.Status}}'
```

Nếu Git báo xung đột, giữ lại thay đổi cục bộ và xử lý trước khi tiếp tục. Chọn **một** trong hai cách dưới đây theo container đang chạy.

### A. Worker pool managed đã kết nối Central

Áp dụng cho `rewards-worker-pool-dashboard-1` với `/etc/rewards-pool/pool.env` và service `rewards-pool-runner`. Dùng script trong repo vừa pull.

```bash
bash scripts/update-managed-cluster.sh --check &&
bash scripts/update-managed-cluster.sh --apply
```

- `--check` chỉ kiểm tra. Script đọc nhãn Compose để dùng đúng project và file proxy, kiểm tra broker trên host khớp với code trong repo, kiểm tra worker và hàng đợi cục bộ. Trước khi dùng `--apply`, kiểm tra riêng các lượt chờ trên Central.
- `--apply` tải image bot, build dashboard, kiểm tra lại máy còn rảnh rồi cập nhật riêng service `dashboard`. Bot chạy trong container tạm khi Central giao việc. Không cần khởi động bot thường trực. Giữ nguyên token, khóa, session, broker và Proxy Manager.
- Nếu đổi tên container, đặt `export POOL_CONTAINER=tên_container` trong Bash trước hai lệnh trên. Với broker cũ hoặc cấu hình riêng, dùng [hướng dẫn cập nhật thủ công](#cập-nhật-code-và-broker). Nếu script dừng, đọc thông báo lỗi và kiểm tra tình trạng máy trước khi cho nhận nick trở lại.
- Sau khi dashboard báo `healthy`, bỏ chọn **Tạm ngừng nhận nick mới**. Kiểm tra cluster **Online**, số worker và proxy trên Central. Máy đang ở chế độ bảo trì có thể hiển thị **Bảo trì** cho tới khi bỏ chọn.
- Không chạy lại migration và không dùng lệnh của mục B trên máy đã chuyển sang pool.

### B. Docker legacy có bot chạy thường trực

Áp dụng khi **cả** `microsoft-rewards-script` và `rewards-dashboard` dùng `compose.yaml` ở gốc repo. Giữ nguyên project, file môi trường và thư mục ban đầu. Chờ bot rảnh rồi chạy các lệnh sau để cập nhật cả hai service.

```bash
sudo docker compose -f compose.yaml config -q &&
sudo docker compose -f compose.yaml pull microsoft-rewards-script &&
sudo docker compose -f compose.yaml build rewards-dashboard &&
sudo docker compose -f compose.yaml up -d --no-deps --no-build --wait microsoft-rewards-script rewards-dashboard &&
sudo docker compose -f compose.yaml ps microsoft-rewards-script rewards-dashboard
```

Kiểm tra dashboard, trạng thái bot và đồng bộ ở **Cluster sync**. Cách này giữ kiến trúc legacy. Nếu muốn nhận lượt chạy từ Central, xem [chuyển sang worker pool](migrate-worker-pool.vi.md). Với dashboard độc lập dùng `compose.cluster.yaml`, bot do máy chạy Control API quản lý và cần cập nhật ở đó.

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

Nếu muốn giữ nguyên bot trên stack mặc định dùng `compose.yaml`, chỉ cập nhật dashboard.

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

Dùng khi thay đổi mã broker hoặc script cập nhật nhanh không hỗ trợ kiểu cài của bạn. Chạy trong Bash từ thư mục gốc repo. Kiểm tra không có worker đang chạy. Nếu máy có file Compose bổ sung, giữ đúng các file đang sử dụng theo kết quả inspect.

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
sudo docker pull ghcr.io/thenetsky/microsoft-rewards-script:4.3.2 &&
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
