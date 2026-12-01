# Rewards Central: lập kế hoạch đổi quà

Tính năng nằm ngay dưới các tổng số trong Rewards Central. Quản trị chọn cluster, nhập **số dư của một ví có khả năng thanh toán**, chỉnh bốn tham số chính; cấu hình tự lưu trong SQLite và lịch tự tính lại. Mặc định không chọn cluster nào. Tổng điểm các tài khoản trong snapshot không phải số dư ví để đổi quà.

## Phạm vi và giả định

- Thu nhập được dự báo đều theo ngày, chỉ cho cluster active + producing + selected. Thu nhập riêng `null` dùng `averageDailyPoints`; giá trị 0 là thu nhập bằng 0.
- Quyền đổi độc lập với quyền sản xuất. Chỉ selected + active + redeemable được thanh toán. Cluster pending không được chọn.
- Quà hiện tại bảo vệ thời gian đến `currentRewardExpiresAt`; nếu chưa nhập, cần đổi ngay ngày 0. Không tích trữ. Nhập thời gian theo UTC.
- Mô phỏng sử dụng khoảng `[0, H)`: tại H không tính thêm một giao dịch. Cuối kỳ cộng thu nhập đến H.
- Số dư thực tế do quản trị xác nhận, không tự cộng thu nhập dự báo vào SQLite. Thực nhận hôm nay lấy lịch sử snapshot, thiếu dữ liệu thì hiển thị chưa xác định.
- Tính năng lập kế hoạch và ghi sổ giao dịch đã thành công bên ngoài; **chưa có kết nối API nhà cung cấp để tự đổi quà**. Form ghi sổ yêu cầu số dư thực tế trước giao dịch và mã/xác nhận. Không ghi nhận quà mới trong khi quà hiện tại còn hạn.
- Không tự tăng ngân sách hoặc đưa cluster ngoài danh sách vào kế hoạch. “Phương án hỗ trợ tìm được” là đề xuất riêng; lịch chính luôn tuân thủ ngân sách cấu hình.

## Công thức và bằng chứng

Với cluster i: `b_i(t+) = b_i(t−) + s_i(t) − C_g x_i,g(t) ≥ 0`, thu nhập giữa các giao dịch là `r_i Δt`. Một giao dịch dùng đúng một cluster. `s_i` chỉ dùng cho quà thường khi không có ví đủ tiền mua quà thường. Điểm dự kiến không dùng để cấp phép giao dịch thật.

Tổng thu nhập sản xuất `R = Σ selected r_i`. Thu nhập dài hạn có thể dùng để đổi `R_pay = Σ selected,redeemable,active r_i`. Chi phí/ngày của quà g là `C_g/D_g`. Đây là phân tích tài chính, không phải chứng minh đủ tiền tại từng thời điểm.

Với hai quà cùng thời hạn D, không hỗ trợ dài hạn:

`p ≤ min(1, max(0, (R_pay D − C_basic)/(C_premium − C_basic)))`.

Nếu `R_pay < C_basic/D`, không có tỷ lệ bền vững; nếu hai giá bằng nhau và đủ thu nhập, trần là 100%. Công thức không áp dụng cho phối hợp danh mục quà bổ sung có thời hạn khác nhau. Với cluster đồng nhất có thu nhập a và đều được sản xuất/đổi, ngưỡng tài chính là `ceil(C_basic/(Da))`. Với thu nhập khác nhau, không thể suy ra một số lượng tối thiểu chung chỉ từ số cluster.

**Chứng chỉ chu kỳ:** chọn m cluster khác nhau và ghép mỗi cluster i vào một lượt j của vòng bằng matching. Yêu cầu `b_i + r_i jD ≥ C_basic` tại lượt đầu và `r_i mD ≥ C_basic` tại mỗi lần trở lại. Sau mỗi vòng số dư trước lượt của từng cluster không giảm. Do quy nạp, vòng quà thường có thể lặp vô hạn. Chứng chỉ chỉ có giá trị khi thu nhập, quyền đổi, giá và thời hạn không đổi. Không tìm được chứng chỉ không đồng nghĩa không có chiến lược khác.

**Cận dưới hỗ trợ:** tại deadline thứ k, mỗi ví có khả năng mua tối đa `floor((b_i+r_i t_k)/C_basic)` quà thường nếu bỏ qua các deadline trước. Nếu tổng năng lực nhỏ hơn k+1, cộng các khoản nhỏ nhất cần để vượt các ngưỡng giá tiếp theo của từng ví. Lấy cận lớn nhất qua các deadline. Đây là relaxation nên là cận dưới hợp lệ cho hai quà cùng hạn, cao cấp không rẻ hơn thường. Tắt cận này khi có quà bổ sung. Nếu lịch khả thi đạt đúng cận thì tổng hỗ trợ tối thiểu trong kỳ đã được chứng minh; không suy ra số quà cao cấp tối ưu.

## Thuật toán triển khai

```text
đọc cấu hình đã lưu và các ví được quản trị chọn
lấy thời điểm hết hạn quà hiện tại làm deadline đầu
với mỗi deadline:
    cộng thu nhập dự báo riêng của từng ví đến deadline
    sinh cặp (cluster, quà), lọc quyền đổi, số dư, ngân sách
    chỉ đề xuất hỗ trợ quà thường khi không ví nào đủ tiền
    với mỗi ứng viên:
        trừ chi phí riêng trên ví đó
        chạy lịch quà thường dự phòng trong khoảng nhìn trước
        tìm chứng chỉ vòng lặp tự vận hành
        loại quà ưu tiên nếu cần hỗ trợ tương lai,
            chưa có chứng chỉ hoặc không đạt mức dự phòng
    xếp theo hỗ trợ trước mắt + dự báo, chứng chỉ, ưu tiên quà, số dư
    chọn ứng viên tốt nhất tìm được và ghi toàn bộ số dư
    nếu không có: báo gián đoạn; không tạo giao dịch giả
khi đầu vào thay đổi: loại kế hoạch cũ và chạy lại
```

Đây là rolling-horizon heuristic, không phải bộ giải tối ưu toàn cục. Lịch dự phòng bên trong dùng greedy; có thể bỏ qua lịch tốt hơn. Ngày cao cấp đầu tiên hiển thị là ngày của phương án tìm được, chưa chứng minh là sớm nhất tuyệt đối. Mức dự phòng khởi điểm đề xuất bằng một quà thường, chỉ là cấu hình vận hành; điều kiện thanh khoản/chứng chỉ mới bảo đảm từng ví trả được tiền.

| Chiến lược | Cách dùng và giới hạn |
|---|---|
| Round Robin | Đối chứng luân phiên ví đủ điều kiện, chỉ quà thường |
| Greedy | Đối chứng chọn ví lớn nhất, chỉ quà thường |
| Premium First | Đối chứng ưu tiên cao cấp ngay khi đủ tiền; có thể làm tăng hỗ trợ sau này |
| Adaptive | Cùng lõi an toàn, chỉ nhìn trước 1 chu kỳ |
| Lookahead | Cùng lõi an toàn, nhìn trước số chu kỳ cấu hình |
| Rolling Horizon | Cùng lịch với Lookahead trên đầu vào tĩnh; tính lại khi đầu vào thực tế thay đổi |
| Dynamic Programming | Bộ kiểm chứng Python chính xác cho 4 deadline đầu của dữ liệu mẫu; không chạy DP toàn bộ 730 ngày |
| MILP | Bộ kiểm chứng SciPy cho cận dưới hỗ trợ 4 deadline đầu; không tuyên bố đã tối ưu lịch cao cấp dài hạn |

DP giữ số dư từng ví làm trạng thái, tăng theo hàm mũ của số lượt/cluster. MILP dùng biến nhị phân chọn ví mỗi lượt, biến hỗ trợ không âm và bất đẳng thức số dư theo từng prefix. Việc thay thế mô hình quà cao cấp bằng quà thường cùng hạn tạo relaxation hợp lệ cho cận dưới hỗ trợ. Runtime không phụ thuộc Python/SciPy.

## Kết quả mẫu được kiểm chứng

Giả định đúng 8 ví và thu nhập như đề bài, bắt đầu đổi ngay ngày 0, thu nhập 150/ví/ngày cố định, dự phòng 3.000, nhìn trước 12 chu kỳ, ngân sách 45:

- Tổng số dư: **15.780**; thu nhập: **1.200/ngày**, **3.600/chu kỳ**.
- Chi phí thường/cao cấp: **1.000 / 1.800 điểm/ngày**; thặng dư quà thường **200/ngày**.
- Ngưỡng tài chính: **7 cluster đồng nhất**; trần cao cấp dài hạn **25%**.
- **Hỗ trợ tối thiểu 45 điểm**, ở Cluster 5 ngày 9. Trước ngày 9 chỉ các ví 1, 2, 3 có khả năng trả một quà thường mà không hỗ trợ; tại ngày 9 ví 5 có 2.955. Không ví nào có khả năng trả hai quà trong prefix này. Vì cần 4 quà nên phải hỗ trợ ít nhất 45. DP và MILP độc lập cho cùng kết quả.
- Từ ngày **12**, vòng dự phòng gồm cluster **1 → 8 → 7 → 6 → 4 → 3 → 2** dài 21 ngày. Mỗi ví nhận 3.150 điểm mỗi vòng, hơn chi phí 3.000; các lượt đầu đều thanh toán được. Đây là bằng chứng vận hành lâu dài sau prefix có hỗ trợ 45.
- Lịch heuristic tìm quà cao cấp đầu tiên ngày **72**; không khẳng định ngày này sớm nhất toàn cục.

| Ngày mô phỏng | Gián đoạn | Hỗ trợ | Thường | Cao cấp |
|---:|---:|---:|---:|---:|
| 30 | 0 | 45 | 10 | 0 |
| 60 | 0 | 45 | 20 | 0 |
| 90 | 0 | 45 | 28 | 2 |
| 180 | 0 | 45 | 49 | 11 |
| 365 | 0 | 45 | 95 | 27 |
| 730 | 0 | 45 | 187 | 57 |

Tỷ lệ cao cấp 730 ngày là **57/244 = 23,36%**; số dư cuối 23.025. Nếu ngân sách là 0, mô phỏng phát hiện gián đoạn ngày 9. Dashboard không tự áp dụng ngân sách mẫu này vào dữ liệu thật.

Dữ liệu đầy đủ: [lịch 60 ngày CSV](reward-planner-verification/first-60-days.csv), [JSON cấu hình, lịch, số dư, đối chứng và kịch bản rủi ro](reward-planner-verification/sample-report.json).

## Rủi ro, hiệu năng và tích hợp

11 kịch bản cố định được so sánh: thu nhập thấp, biến động, mất ngày, dừng cluster, loại cluster, mất quyền đổi, tăng giá, giảm hạn, ngừng hỗ trợ, thất bại giao dịch đầu rồi thử ví khác, số dư thấp hơn snapshot. Đây là stress test có giả định rõ, không phải xác suất thống kê đã hiệu chuẩn. `incomeFactor` cho phép quản trị giảm dự báo theo mức thận trọng. Các mode Growth/Balanced/Premium/Safe/Emergency không tự sửa trạng thái thực tế.

Giới hạn đầu vào: 200 cluster, 40 chu kỳ nhìn trước, 730 ngày, 12 quà bổ sung. Worker thread cô lập tính toán khỏi HTTP server; cache tối đa một phút cho cùng dữ liệu; timeout 30 giây. Benchmark một lần trên môi trường phát triển (730 ngày, mặc định, dữ liệu đồng nhất tổng hợp): 8/32/100/200 cluster khoảng 29/167/902/2.966 ms **cho một mô phỏng**, không phải toàn báo cáo nhiều kịch bản; dữ liệu khó có thể chạm timeout. Không có bảo đảm độ trễ sản xuất.

API cùng xác thực session và kiểm tra origin như dashboard:

- `GET /api/reward-plan`: cấu hình, version, ví, inputRevision, 100 sự kiện gần nhất.
- `PUT /api/reward-plan`: cấu hình và toàn bộ lựa chọn cluster; yêu cầu version khớp.
- `GET /api/reward-plan/report`: phân tích, 60 ngày, 6 mốc dài hạn, đối chứng, rủi ro, cận hỗ trợ và đề xuất ngân sách.
- `POST /api/reward-plan/events`: ghi nhận `support` hoặc `redemption`; kiểm tra version + inputRevision, quyền sử dụng, số dư thực tế và quà đang còn hạn. Ghi sổ và cập nhật số dư/cấu hình trong một transaction SQLite.

Không lưu các lịch dự báo làm lệnh giao dịch. Snapshot và cấu hình đổi làm cache hết hiệu lực. UI kiểm tra thay đổi từ phiên quản trị khác mỗi 15 giây, ngay lập tức ẩn báo cáo khi chỉnh đầu vào; dữ liệu lỗi không giữ lại lịch cũ.

Kiểm chứng lại:

```sh
cd reward-dashboard-back
npm test
python3 -m venv /tmp/rewards-planner-verify
/tmp/rewards-planner-verify/bin/pip install scipy
cd ..
/tmp/rewards-planner-verify/bin/python reward-dashboard-back/scripts/verify-planner.py
```

Các kiểm thử gồm số dư độc lập, không dùng cluster ngoài danh sách, quyền sản xuất/đổi độc lập, cấu hình động, thời hạn quà hiện tại, số dư chưa biết, chứng chỉ lặp, kiểm tra bảo toàn điểm với đầu vào ngẫu nhiên có seed, lưu SQLite và từ chối ghi dữ liệu cũ. Kiểm tra trình duyệt thực hiện ở 1440px và 390px: autosave, reload, không lỗi JavaScript, bảng cuộn trong container và không tràn viewport.
