# Điều phối nhiều người dùng ở Rewards Central

[Hướng dẫn cập nhật các máy cluster khác](update-clusters.vi.md)

Máy chính dùng cả hai file bổ sung `compose.pool.proxy.yaml` và `compose.pool.central-local.yaml`. Agent kết nối thẳng tới Central qua mạng riêng Docker. Các máy ở xa dùng HTTPS.

## Phạm vi

Mở `/runs` để quản lý công việc. User thường vào thẳng giao diện này ở `/`. Admin vẫn có dashboard tổng hợp cũ ở `/`, bao gồm báo cáo đổi quà. Cả URL trực tiếp lẫn API đổi quà yêu cầu admin. Người dùng mới và người dùng thường từ bản cũ đều chờ admin phê duyệt tại `/runs#admin`. Khi dùng Authentik, nhóm `authentik Admins` ánh xạ vào chủ sở hữu `admin`. Nhật ký quản trị ghi tên SSO của người thực hiện.

Mặc định mỗi user có 20 nick, 5 proxy cá nhân, 1 Run và 1 worker đồng thời, 4 lần chạy tay mỗi ngày theo giờ Việt Nam. Admin chỉnh các hạn mức riêng. Central tính lượt khi nhận Run hợp lệ, kể cả khi sau đó người dùng hủy. Lỗi xác thực, lỗi kiểm tra đầu vào và xung đột không mất lượt. Admin không chịu hạn mức này.

Một Run dùng chung một cấu hình, xử lý lần lượt từng nick. Bật tối đa một lịch hằng ngày, không có lịch riêng theo nhóm. Nếu đang hết slot Run, lịch sẽ chờ đến khi có slot trong ngày. Các nick đã hoàn tất trong ngày, kể cả 0 điểm, được bỏ qua. Lỗi, partial và bị hủy vẫn đủ điều kiện. Không tự chạy lại lịch đã kích hoạt. Khi một nick có phiên nhưng máy cũ offline, nick đó chờ, nick khác đủ điều kiện vẫn chạy được. Chuyển cluster bằng tay cần xác nhận. Một lần chạy trực tiếp bằng CLI bên ngoài dashboard không tự phát sinh bản ghi.

Trong **Lượt chạy**, chọn giờ bắt đầu để xem log từng Run. Admin có thể tạm dừng sau nick hiện tại, tiếp tục, dừng sau nick này hoặc Force Stop. Khi bị thu hồi quyền đang dùng hoặc bị khóa, các nick chờ bị hủy. Force Stop gửi lệnh ngắt worker đang chạy. Nếu cluster mất mạng, trạng thái vẫn là đang buộc dừng đến khi agent kết nối và xác nhận. Chế độ bảo trì toàn hệ thống chặn Run mới và cho phép các Run hiện có hoàn tất. Bảo trì một cluster chặn cấp nick mới cho riêng cluster đó.

Cluster gửi báo cáo khoảng 500 ms một lần. Giao diện nhận thông báo thay đổi qua SSE và đồng bộ lại mỗi giây. Khi mạng chậm hoặc đứt kết nối, có thể trễ hơn. Lưu tối đa 24 giờ log, 90 ngày Run và nhật ký quản trị, 365 ngày tác vụ. Giữ lịch sử điểm lâu dài. Màn hình hiển thị 80 Run đã kết thúc gần nhất, mọi Run đang hoạt động và 250 dòng cuối của Run được chọn.

## Tài khoản và cấu hình Run

- **Điểm đã nhận** mặc định hiển thị 7 ngày. Chọn 30 ngày hoặc lọc nhóm để đổi phạm vi. Admin mặc định thấy **Tất cả các nhóm** và **Admin sở hữu**. Chọn **Tất cả tài khoản** để xem mọi chủ sở hữu. Biểu đồ tính điểm từ 0 giờ Việt Nam mỗi ngày cho các tài khoản đang hiển thị. Dấu gạch ngang cho biết ngày chưa có dữ liệu. Chạm vào cột hoặc dùng phím mũi tên để đọc số điểm.
- Tìm theo một hoặc nhiều từ, có dấu hoặc không dấu. Dùng **Bộ lọc** để kết hợp nhiều điều kiện. Bấm tiêu đề cột để đảo thứ tự tăng hoặc giảm, hoặc chọn **Sắp xếp** trên điện thoại. Nút mũi tên vòng tròn đặt lại riêng bảng đó. Bộ lọc được giữ khi dữ liệu cập nhật và khi chuyển thẻ trong trang. Tải lại trang để trở về mặc định. Tìm kiếm trong lịch sử áp dụng cho các bản ghi đã tải.
- Khi lọc danh sách, những tài khoản bị ẩn được bỏ chọn. Admin chỉ có thể chọn hàng loạt tài khoản mình sở hữu.
- Đánh dấu các tài khoản của bạn rồi chọn **Sửa hàng loạt**. Có thể đổi nhóm, bỏ nhóm hoặc gán cùng một proxy đã được cấp quyền. Trường nào muốn giữ thì để nguyên. Nếu có tài khoản đang chạy, đang chờ hoặc thiếu quyền, toàn bộ thao tác bị hủy.
- Vào **Thiết lập → Thêm cấu hình → Giữa hai tài khoản** để nhập khoảng chờ từ 0 đến 3.600 giây. Cấu hình mới gợi ý 60–180 giây. Central chọn thời gian chờ sau mỗi tài khoản. Nhập hai giá trị bằng nhau để chờ cố định. Cấu hình cũ giữ nguyên số giây đã lưu. Nếu chọn **Mặc định**, thời gian chờ do cluster cung cấp. Lượt đang chạy giữ cấu hình lúc bắt đầu.
- Nút mặt trời hoặc mặt trăng ở đầu trang chuyển giao diện sáng và tối. Lần đầu mở trang dùng giao diện hệ thống. Trình duyệt lưu lựa chọn của bạn.

## Chuẩn bị

1. Chỉ cho reverse proxy tin cậy kết nối tới các cổng web. Xóa toàn bộ header `X-Authentik-*` do client gửi trước forward-auth. Chuyển tiếp `X-Authentik-Username`, `X-Authentik-Uid` và `X-Authentik-Groups` từ Authentik. Bật SSO cả cho `/calculate`, `/caculate`, `/caculate.js` và `/api/public/*`. Các đường dẫn này từng được bỏ qua SSO.
2. Cho phép giao tiếp máy với máy ở `POST /api/agent` qua HTTPS, không chuyển sang màn hình đăng nhập. Backend bắt buộc Bearer token dành riêng cho từng cluster. Giữ đường dẫn ingest, ping và command của cluster cũ. Với Caddy, danh sách path cho máy có thể dùng dòng dưới. Giữ `flush_interval -1` cho SSE.

   ```caddyfile
   path /api/health /api/ping /api/test /api/ingest /api/agent /api/commands/poll /api/commands/*/ack /api/commands/*/logs /api/commands/*/authorize
   ```

3. Dùng hai khóa ngẫu nhiên độc lập, mỗi khóa từ `openssl rand -hex 32`. Đặt `PROXY_INVENTORY_TOKEN` ở cả Proxy Manager và pool. Pool dùng `CENTRAL_URL=https://rewards.dantruong.cv` và `MANAGED_TOKEN`. Với cluster mới, lấy MANAGED_TOKEN một lần khi admin chọn **Thêm cluster**. Với 9 nick hiện có, tự tạo MANAGED_TOKEN cho script migration và pool, không tạo cluster trùng trong UI.
4. Central dùng AES-256-GCM. Nếu không đặt `CENTRAL_VAULT_KEY`, file `managed.key` được tạo với quyền 0600 trong thư mục dữ liệu. Sao lưu khóa tách biệt. Nếu dùng biến môi trường, cấp cùng khóa hex 64 ký tự cho script migration và service Central. Không gửi khóa qua chat hay commit vào Git.
5. Chỉ cấp Tailscale cho cluster có đường kết nối tới proxy đó. Với máy này dùng thêm `-f compose.pool.proxy.yaml` sau `-f compose.pool.yaml`. Kiểm tra cùng mạng Docker `rewards-dashboard-stack` cho worker. Proxy riêng hỗ trợ HTTP với IPv4 công cộng, có thể có tài khoản và mật khẩu. Không tự chuyển về IP trực tiếp khi proxy mất kết nối. Cấp quyền IP trực tiếp theo từng user và cluster.

## Chuyển từ worker pool trên máy này

Kiểm tra khô bằng Node 22.13+ từ thư mục repo. Lệnh này chỉ đọc dữ liệu nguồn và tạo đích trong bộ nhớ.

```bash
sudo node --env-file=/etc/rewards-pool/pool.env scripts/migrate-central.cjs \
  /var/lib/rewards-pool/current \
  /var/lib/docker/volumes/reward-dashboard-back_reward-dashboard-back-data/_data \
  /var/lib/docker/volumes/rewards-ts-proxy-manager-data/_data/proxies.sqlite
```

Đối chiếu 9 nick, 6 Tailscale, 3 IP trực tiếp, 9 có phiên, 5 trong lịch 11h50. Script chỉ đếm các phiên trùng tài khoản trong danh sách. Cookie không rời máy. Có dữ liệu phiên không đảm bảo phiên còn hiệu lực.

Khi chuyển thật, đợi hết worker, dừng dashboard pool, broker và Central. Sao lưu dữ liệu Central, thư mục pool, cấu hình môi trường, khóa, phiên, dữ liệu Proxy Manager và image/broker cũ. Chạy lại lệnh trên với `--apply` ở cuối. Script tự sao lưu SQLite Central trước khi ghi, kiểm tra trùng và nhập trong một giao dịch. Lịch qua giờ trong ngày chuyển đổi chỉ bắt đầu từ ngày hôm sau. Giữ nguyên file nguồn và các snapshot cũ để đối chiếu.

Cập nhật các file `accountVault.js`, `envCredentials.js`, `runnerSocket.js`, `dockerWorker.js` từ `rewards-dashboard/lib` vào `/opt/rewards-pool/lib` trước khi bật lại broker. Phiên của account mới dùng vùng lưu riêng theo ID. Bật lại Central, riêng service `ts-proxy-manager` rồi broker, sau cùng là pool có MANAGED_TOKEN. Chỉ thao tác riêng service proxy trong `compose.yaml` để tránh khởi động bot legacy và cron cũ. Lịch local và kênh nhận lệnh cũ bị tắt khi chạy managed. Pool không có MANAGED_TOKEN vẫn dùng đường điều khiển legacy. Proxy Manager mới ngừng chỉnh tài khoản trong .env và ngừng restart bot.

Kiểm tra tài khoản admin, lịch, số proxy hoạt động, log và trạng thái trong `/runs`. Chạy thử một tài khoản được phép trước khi mở rộng quyền. User thiết lập Telegram trong **Thiết lập**, dùng **Gửi thử** để kiểm tra.

## Khôi phục

Dừng nhận Run mới và chờ worker hoàn tất. Dừng pool và Central trước khi khôi phục. Sao lưu riêng phần dữ liệu phát sinh sau chuyển đổi. Phục hồi đồng bộ broker, image, cấu hình, SQLite và các khóa từ cùng mốc sao lưu. Không ghép WAL của bản mới vào DB cũ. Kiểm tra chỉ có một bộ lập lịch đang hoạt động và giữ danh sách nick đã chạy trong ngày để tránh lặp.
