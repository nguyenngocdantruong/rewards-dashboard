# Chuyển bot v4.3.2 sang Cluster Dashboard quản lý tài khoản

## Phạm vi áp dụng

Tài liệu này mô tả bước chuyển từ bot legacy sang worker pool độc lập. Máy chính đã chuyển tiếp sang [Central managed](managed-central.vi.md). Trên máy chính, đăng nhập qua Authentik và quản lý tài khoản, lịch, Run tại Central. Để cập nhật code trên cluster khác, xem [hướng dẫn cập nhật](update-clusters.vi.md).

## Worker pool độc lập

- Dùng **Encrypted backup** để xuất danh sách tài khoản. Restore cần cùng POOL_KEY và chỉ thêm email còn thiếu. Bản xuất này không chứa lịch sử, session hoặc lịch chạy.
- Sao lưu cả `/var/lib/rewards-pool/current` khi không có worker, kèm bản sao khóa lưu riêng ở nơi an toàn. Thư mục dashboard chứa SQLite, cấu hình mã hóa và thông tin đồng bộ. Thư mục workers chứa sessions.db. Cookie và dữ liệu lịch sử cần được bảo vệ bằng quyền truy cập hệ thống.
- Xem vị trí bản sao trước khi chuyển bằng `sudo cat /etc/rewards-pool/backup-path`. Các container cũ được dừng để có thể quay lui.

**Không chạy lại toàn bộ compose.yaml cũ trên máy đã chuyển.** Lệnh này có thể khởi động bot cũ cùng lịch cũ. Khi bảo trì proxy, chỉ thao tác riêng service ts-proxy-manager. Tránh restart dashboard hoặc broker khi có worker đang chạy.

Kiểm tra dịch vụ từ thư mục gốc của dự án.

```sh
sudo systemctl status rewards-pool-runner
sudo docker compose --env-file /etc/rewards-pool/pool.env -f compose.pool.yaml ps
docker compose -f reward-dashboard-back/compose.yaml ps
```

## Chuyển một máy legacy khác

1. Cập nhật Central trước, chờ bot và hàng đợi rảnh, tạm ngừng gửi lệnh. Ghi lại ID cluster, múi giờ, cron, danh sách nick loại trừ và các mount. Dừng dashboard cũ, kiểm tra bot vẫn idle rồi dừng bot. Vô hiệu hóa helper khởi động lại bot cũ nếu có. Giữ container bot đã dừng để script đọc đúng biến môi trường mà bot sử dụng.
2. Sao lưu volume dashboard, bot-config, bot-sessions, file môi trường và cơ sở dữ liệu Central. Bảo vệ các bản sao như mật khẩu. Script chỉ ghi vào thư mục đích mới. Nó từ chối ghi đè, email trùng, dữ liệu pool đã chuyển và hai lịch cùng bật. Nếu cả hai lịch bật, giải quyết xung đột trước khi chuyển.
3. Dùng Node.js 22.13+ hoặc 24. Tạo `/etc/rewards-pool/pool.env` chỉ root đọc được, với POOL_USERNAME, POOL_PASSWORD, POOL_KEY ngẫu nhiên 64 ký tự hex, POOL_HOST_DATA, POOL_DASHBOARD_DATA, POOL_CONFIG_FILE, POOL_SLOTS và TZ. Dùng `openssl rand -hex 32` để tạo khóa một lần, giữ khóa xuyên suốt. POOL_HOST_DATA là thư mục đích chưa tồn tại, POOL_DASHBOARD_DATA là thư mục con dashboard. POOL_CONFIG_FILE trỏ đến file JSON ban đầu. Khi script đã nhập cấu hình, dùng file chứa `{}` để tránh mount bí mật cũ. POOL_IMPORT_FILE mặc định là /dev/null.
4. Ví dụ sau áp dụng cho cấu trúc thư mục của repo này. Chỉ thực hiện trên máy chưa chuyển. Thay đường dẫn nếu layout khác. Chỉ source file môi trường do bạn kiểm soát.

```sh
sudo bash -ec '
  set -a
  source /etc/rewards-pool/pool.env
  source_data=$(docker volume inspect -f "{{.Mountpoint}}" rewards-dashboard-cluster-data)
  node scripts/migrate-pool.cjs "$source_data" ./bot-config ./bot-sessions/sessions.db "$POOL_HOST_DATA" microsoft-rewards-script
'
```

Tham số cuối cũng nhận đường dẫn tới file .env có biến ACCOUNT_N_* nếu container không còn. Với nguồn là container, script đọc biến môi trường có hiệu lực. Script giữ số thứ tự gốc kể cả khi có khoảng trống, sao chép dashboard.sqlite và cluster-export.json, sao lưu SQLite session, mã hóa roster cùng config bằng AES-256-GCM và chuyển lịch đang bật trong schedule.json sang lịch local. Nếu bot dùng sessionPath khác, chọn đúng file SQLite. Nếu thiếu schedule.json, kiểm tra trước xem bot có dùng lịch từ biến môi trường hay không. Lịch chỉ cấu hình qua môi trường cần nhập lại thủ công.

5. Xem [hướng dẫn worker pool](worker-pool.md). Đảm bảo image bot 4.3.2 đã có trên máy. Cài runner với cùng đường dẫn, số slot, múi giờ và mạng Docker của proxy. Mẫu service dùng /var/lib/rewards-pool/current và rewards-dashboard-stack. Nếu không dùng mạng riêng, bỏ dòng POOL_NETWORK. Dùng thư mục IPC chỉ cho dashboard đáng tin cậy. Runner có đặc quyền điều khiển Docker.

```sh
sudo install -d /opt/rewards-pool/lib
sudo install -m644 rewards-dashboard/lib/{runnerSocket,dockerWorker,accountVault,envCredentials}.js /opt/rewards-pool/lib/
sudo install -m644 scripts/rewards-pool-runner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rewards-pool-runner
sudo docker compose --env-file /etc/rewards-pool/pool.env -f compose.pool.yaml up -d --build --wait
```

6. Đối chiếu số nick, proxy, lịch sử, phiên và ID trước khi chạy. Central phải nhận workerPool=true và đúng số slot. Kiểm tra bằng tài khoản thử trước khi chạy hàng loạt. Mỗi lần cập nhật mã runner cần cài lại các file host và restart service khi không có job.

## Quay lui

Chờ hết worker, sao lưu những thay đổi sau chuyển đổi rồi dừng dashboard pool và service runner. Chỉ khi cả hai đã dừng mới khởi động lại container bot và dashboard cũ. Bật lại helper cũ nếu cần. Xác nhận chỉ một lịch được bật và gửi lại snapshot legacy. Các thay đổi mới trong kho pool không tự đồng bộ ngược vào .env và SQLite cũ.
