# Dr. Unslopovich's diagnosis — Rewards Central

**Kết luận** · Người dùng có thể xem điểm theo nhóm, chọn nhiều tài khoản và đổi nhóm hoặc kết nối trong một lần lưu. Trên điện thoại, mỗi tài khoản hiển thị điểm hôm nay, kết nối và nơi lưu phiên ngay trong hàng.

**Phạm vi** · Trang `/runs` của Central, các thẻ Tài khoản, Thiết lập, Lượt chạy và Quản trị. HTML, CSS và JavaScript thuần. Kiểm tra bằng Chromium với dữ liệu mẫu và máy chủ Node có SQLite riêng. Các đường dẫn dưới đây tính từ `reward-dashboard-back/`.

**Điểm đánh giá** · 15/24 Admitted → 21/24 Discharged

| Tiêu chí | Trước → Sau | Bằng chứng |
| --- | --- | --- |
| Task path | 2 → 4 | Trước đây phải sửa từng tài khoản. Biểu mẫu `public/managed.js:226` cho giữ nguyên từng trường. `lib/managed.js:643` kiểm tra quyền và hủy cả đợt nếu có tài khoản bận. |
| Truth | 2 → 4 | `lib/managed.js:588` tính trọn ngày Việt Nam theo nhóm hiện tại. `public/managed.js:140` tách ngày chưa ghi nhận khỏi ngày nhận 0 điểm. |
| Native fit | 3 → 3 | `public/managed.js:41` nhớ lựa chọn giao diện. `public/managed.css:886` xếp lại hàng trên điện thoại. Chưa kiểm tra Safari trên thiết bị thật. |
| States and input | 3 → 3 | `public/managed.js:262` hỗ trợ bàn phím và con trỏ. Đã thử dữ liệu trống, khoảng thời gian sai, mất quyền, cập nhật khi lọc nhóm và phục hồi sau khóa SQLite. Chưa thử mạng di động chập chờn. |
| Access | 2 → 3 | `public/managed.css:348` và `public/managed.css:707` giữ chỉ báo tiêu điểm và tôn trọng tùy chọn giảm chuyển động. 30 cột trên điện thoại có vùng chạm hẹp. |
| Specificity | 3 → 4 | `public/managed.js:210` đặt biểu đồ cạnh lịch. `public/managed.js:552` tách khoảng chờ giữa hai tài khoản khỏi khoảng chờ giữa các tìm kiếm. |

**Kiểm tra giao diện** · Ảnh trước và sau ở 320, 375, 640, 768, 1280 và 1920 px. Kiểm tra sáng và tối, cùng biểu đồ 30 ngày ở 320, 375 và 640 px với mật độ 2×. Không phát hiện tràn ngang toàn trang. Bộ quét web cho cả ba tệp managed trả về `"findings": []` sau khi đổi dấu chấm trạng thái thành biểu tượng có nhãn.

**Hiệu năng** · Chưa đo bằng công cụ lập hồ sơ. Tại `public/managed.js:678`, cập nhật riêng log không vẽ lại biểu đồ trên trang tài khoản.

**Chưa kiểm tra** · Thiết bị di động thực, trình đọc màn hình, mức chữ lớn nhất và zoom 200% trực tiếp trên trình duyệt. Kiểm tra khung nhìn 640 px ở mật độ 2× chỉ mô phỏng kích thước hiển thị. Các lượt chạy thử dùng tác nhân giả lập.
