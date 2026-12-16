#!/usr/bin/env bash
# Existing managed worker pools only. Run from the checkout used by Compose.
set -euo pipefail
abort_update() { printf '%s\n' "$*" >&2; exit 1; }
mode=${1:---check}
[[ $# -le 1 && ( "$mode" == --check || "$mode" == --apply ) ]] || abort_update 'Dùng --check hoặc --apply.'
cd "$(git rev-parse --show-toplevel)"
[[ -f compose.pool.yaml ]] || abort_update 'Chạy trong repo rewards-dashboard.'

container=${POOL_CONTAINER:-rewards-worker-pool-dashboard-1}
label() {
  sudo docker inspect --format "{{index .Config.Labels \"com.docker.compose.project$1\"}}" "$container"
}
project=$(label '')
files=$(label .config_files)
envfile=$(label .environment_file)
[[ -n "$project" && "$envfile" == /etc/rewards-pool/pool.env ]] ||
  abort_update 'Cấu hình Compose khác mặc định. Xem cập nhật thủ công trong docs/update-clusters.vi.md.'
IFS=, read -r -a configs <<< "$files"
[[ "${configs[0]}" == "$PWD/compose.pool.yaml" ]] || abort_update 'Kiểm tra lại repo và kiểu cài đặt worker pool.'
compose=(sudo docker compose --project-name "$project" --env-file "$envfile")
for file in "${configs[@]}"; do
  case "$file" in
    "$PWD/compose.pool.yaml"|"$PWD/compose.pool.proxy.yaml") compose+=(-f "$file");;
    *) abort_update 'Chỉ hỗ trợ pool từ xa dùng compose.pool.yaml và tùy chọn compose.pool.proxy.yaml.';;
  esac
done
"${compose[@]}" config -q
id=$("${compose[@]}" ps -q dashboard)
[[ -n "$id" && "$id" == "$(sudo docker inspect --format '{{.Id}}' "$container")" ]] ||
  abort_update 'Dashboard đang chạy không khớp với project Compose.'

# This update never replaces the host broker. A broker upgrade needs a separate stop/start.
sudo systemctl is-active --quiet rewards-pool-runner || abort_update 'Broker chưa hoạt động.'
for file in runnerSocket dockerWorker accountVault envCredentials; do
  sudo cmp -s "rewards-dashboard/lib/$file.js" "/opt/rewards-pool/lib/$file.js" ||
    abort_update "Broker khác phiên bản ($file.js). Xem mục cập nhật code và broker trong docs/update-clusters.vi.md."
done
bot_image=ghcr.io/thenetsky/microsoft-rewards-script:4.3.2
grep -Fq "\"$bot_image\"" rewards-dashboard/lib/dockerWorker.js || abort_update 'Kiểm tra lại phiên bản image bot của broker.'
check_idle() {
  local active
  active=$(sudo docker ps -q --filter label=rewards.job)
  [[ -z "$active" ]] || abort_update 'Còn worker đang chạy. Thử lại sau.'
  sudo docker exec "$id" node -e '
    const db=new (require("node:sqlite").DatabaseSync)("/data/dashboard.sqlite",{readOnly:true});
    if(!process.env.MANAGED_TOKEN || db.prepare("SELECT count(*) n FROM pool_jobs").get().n) process.exit(1);
  ' || abort_update 'Cluster chưa bật managed, hàng đợi chưa trống hoặc không đọc được dữ liệu.'
}
check_idle
printf '%s\n' 'Đúng worker pool. Máy hiện không có job cục bộ.'
if [[ "$mode" == --check ]]; then
  printf '%s\n' 'Chưa cập nhật. Kiểm tra Run đang chờ ở Central và bật bảo trì riêng cluster trước khi dùng --apply.'
  exit 0
fi
sudo docker pull "$bot_image"
"${compose[@]}" build dashboard
check_idle
"${compose[@]}" up -d --no-build --no-deps --wait dashboard
"${compose[@]}" ps dashboard
printf '%s\n' 'Kiểm tra cluster ở Central và tắt bảo trì riêng cluster khi sẵn sàng.'
