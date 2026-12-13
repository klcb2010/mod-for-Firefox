#!/system/bin/sh
# ============================================================
#  Magisk 模块备份 / 还原
#  - 兼容 Android mksh (toybox)，POSIX sh 写法
#  - 备份文件与脚本放同一目录
#  - 兼容旧文件名 modules_backup.tar.gz 与新的 modules_backup_<日期>.tar.gz
#  - 任何一步失败都会打印原因，绝不静默
#
#  运行方式（必须先 root）：
#      su
#      sh /storage/emulated/0/modules_magisk_backup.sh
# ============================================================
 
SELF="$0"
if [ -L "$SELF" ]; then
    _r=$(readlink -f "$SELF" 2>/dev/null) && [ -n "$_r" ] && SELF="$_r"
fi
SCRIPT_DIR=$(cd "$(dirname "$SELF")" 2>/dev/null && pwd)
[ -z "$SCRIPT_DIR" ] && SCRIPT_DIR=$(pwd)
 
MOD_ROOT="/data/adb"
MODULES_DIR="$MOD_ROOT/modules"
UPDATE_DIR="$MOD_ROOT/modules_update"
 
SEL_BACKUP=""
 
# ------------------------------------------------------------
# 基础
# ------------------------------------------------------------
check_root() {
    _uid=$(id -u 2>/dev/null)
    if [ "$_uid" != "0" ]; then
        printf '需要 root 权限。正确用法：\n'
        printf '    su\n'
        printf '    sh "%s"\n' "$SELF"
        exit 1
    fi
    if [ ! -d "$MOD_ROOT" ]; then
        printf '找不到 %s，这不是 Magisk 环境？\n' "$MOD_ROOT"
        exit 1
    fi
}
 
pause() {
    printf '\n按回车返回主菜单'
    read -r _dummy
}
 
list_backups() {
    ls -1t "$SCRIPT_DIR"/modules_backup*.tar.gz 2>/dev/null
}
 
# 从归档里列出模块名（去掉隐藏目录，如 .hyperos-accessibility-fix-files）
archive_mods() {
    tar -tzf "$1" 2>/dev/null \
        | awk -F/ '$1=="modules" && NF>=3 {print $2}' \
        | grep -v '^\.' \
        | sort -u
}
 
size_of() {
    ls -lh "$1" 2>/dev/null | awk '{print $5}'
}
 
# 选择备份文件，结果放 SEL_BACKUP
pick_backup() {
    _n=$(list_backups | wc -l | tr -d ' ')
    if [ "$_n" -eq 0 ]; then
        printf '\n没有找到备份文件：%s/modules_backup*.tar.gz\n' "$SCRIPT_DIR"
        return 1
    fi
    if [ "$_n" -eq 1 ]; then
        SEL_BACKUP=$(list_backups | head -n 1)
        printf '\n使用备份：%s\n' "$SEL_BACKUP"
        return 0
    fi
    printf '\n可用备份：\n'
    _bklist=$(list_backups)
    _i=0
    while IFS= read -r _f; do
        [ -z "$_f" ] && continue
        _i=$((_i + 1))
        printf '  %2d) %s  (%s)\n' "$_i" "$(basename "$_f")" "$(size_of "$_f")"
    done <<EOF
$_bklist
EOF
    printf '请选择编号 [1-%d]，回车取消：' "$_i"
    read -r _c
    case "$_c" in
        ''|*[!0-9]*) printf '已取消\n'; return 1 ;;
    esac
    SEL_BACKUP=$(printf '%s\n' "$_bklist" | sed -n "${_c}p")
    if [ -z "$SEL_BACKUP" ]; then
        printf '编号超出范围\n'
        return 1
    fi
    printf '使用备份：%s\n' "$SEL_BACKUP"
    return 0
}
 
# 还原后检查：数量 / remove 标记 / disable 标记
post_checks() {
    _n=$(ls -1 "$MODULES_DIR"/*/module.prop 2>/dev/null | wc -l | tr -d ' ')
    printf '\n已还原模块数量（module.prop）：%d\n' "$_n"
 
    _rm=$(ls -1d "$MODULES_DIR"/*/remove 2>/dev/null)
    if [ -n "$_rm" ]; then
        printf '\n!! 以下模块带 remove 标记，重启后会被 Magisk 自动删除：\n'
        printf '%s\n' "$_rm" | sed 's|/remove$||; s|.*/||' | sed 's/^/   - /'
        printf '   要保留它们，请删除对应的 remove 文件（脚本不会替你删）\n'
    fi
 
    _dis=$(ls -1d "$MODULES_DIR"/*/disable 2>/dev/null)
    if [ -n "$_dis" ]; then
        printf '\n以下模块当前是禁用状态（备份里就是这样）：\n'
        printf '%s\n' "$_dis" | sed 's|/disable$||; s|.*/||' | sed 's/^/   - /'
    fi
 
    printf '\n重启后生效：reboot\n'
}
 
# ------------------------------------------------------------
# 1. 备份
# ------------------------------------------------------------
do_backup() {
    printf '\n'
    if [ ! -d "$MODULES_DIR" ]; then
        printf '目录不存在：%s\n' "$MODULES_DIR"
        return 1
    fi
    if [ -z "$(ls -A "$MODULES_DIR" 2>/dev/null)" ]; then
        printf '%s 是空的，没有可备份内容\n' "$MODULES_DIR"
        return 1
    fi
 
    _stamp=$(date +%y%m%d_%H%M%S)
    _out="$SCRIPT_DIR/modules_backup_${_stamp}.tar.gz"
    _tmp="$SCRIPT_DIR/.modbak.tmp.$$.tar.gz"
 
    printf '正在打包 %s ...\n' "$MODULES_DIR"
    # 不用 tar|gzip，直接 -czf，失败能拿到真实退出码和报错
    if ! tar -czf "$_tmp" -C "$MOD_ROOT" modules; then
        printf '打包失败，原因见上方报错\n'
        rm -f "$_tmp"
        return 1
    fi
    if [ ! -s "$_tmp" ]; then
        printf '生成的备份是空文件，已删除\n'
        rm -f "$_tmp"
        return 1
    fi
    if cp -f "$_tmp" "$_out" 2>/dev/null; then
        rm -f "$_tmp"
        printf '备份完成：%s\n' "$_out"
        printf '大小：%s\n' "$(size_of "$_out")"
    else
        printf '写入 %s 失败，备份留在 %s\n' "$SCRIPT_DIR" "$_tmp"
        return 1
    fi
    return 0
}
 
# ------------------------------------------------------------
# 2. 全量还原
# ------------------------------------------------------------
do_restore_all() {
    pick_backup || return 1
    _a="$SEL_BACKUP"
 
    _cnt=$(archive_mods "$_a" | wc -l | tr -d ' ')
    if [ "$_cnt" -eq 0 ]; then
        printf '\n备份文件读不出模块清单：\n'
        printf '  - 可能文件损坏，先试：tar -tzf "%s" | head\n' "$_a"
        printf '  - 或结构不是 modules/<名>/ （用 tar -tzf 看第一层）\n'
        return 1
    fi
 
    printf '\n将把 %s 整体替换为备份内容，共 %d 个模块。\n' "$MODULES_DIR" "$_cnt"
    printf '当前状态会先另存为 modules.bak.<时间戳>，可回退。\n'
    printf '确认全量还原？(y/N) '
    read -r _yn
    case "$_yn" in
        y|Y) ;;
        *) printf '已取消\n'; return 0 ;;
    esac
 
    # 清 modules_update，否则重启时会覆盖还原结果
    if [ -d "$UPDATE_DIR" ] && [ -n "$(ls -A "$UPDATE_DIR" 2>/dev/null)" ]; then
        printf '发现 %s 有内容（重启会覆盖还原结果），正在清空...\n' "$UPDATE_DIR"
        rm -rf "$UPDATE_DIR"/* 2>/dev/null
        rm -rf "$UPDATE_DIR"/.[!.]* 2>/dev/null
    fi
 
    # 留回退点
    _bak="$MOD_ROOT/modules.bak.$(date +%y%m%d_%H%M%S)"
    if [ -d "$MODULES_DIR" ]; then
        if cp -a "$MODULES_DIR" "$_bak"; then
            printf '当前状态已另存：%s\n' "$_bak"
        else
            printf '警告：另存失败，继续还原（回退点不可用）\n'
            _bak=""
        fi
    fi
 
    rm -rf "$MODULES_DIR"
    if ! tar -xzf "$_a" -C "$MOD_ROOT"; then
        printf '解压失败！尝试回滚...\n'
        if [ -n "$_bak" ] && [ -d "$_bak" ]; then
            rm -rf "$MODULES_DIR"
            mv "$_bak" "$MODULES_DIR" && printf '已回滚到还原前状态\n'
        else
            printf '没有可用回退点，请手动检查 %s\n' "$MODULES_DIR"
        fi
        return 1
    fi
 
    chown -R 0:0 "$MODULES_DIR" 2>/dev/null
    chmod 755 "$MODULES_DIR" 2>/dev/null
    printf '解压完成\n'
    post_checks
    return 0
}
 
# ------------------------------------------------------------
# 3. 选择性还原
# ------------------------------------------------------------
do_restore_pick() {
    pick_backup || return 1
    _a="$SEL_BACKUP"
 
    _list=$(archive_mods "$_a")
    if [ -z "$_list" ]; then
        printf '\n备份文件读不出模块清单，先执行：tar -tzf "%s" | head\n' "$_a"
        return 1
    fi
 
    printf '\n备份中的模块：\n'
    _i=0
    _names=""
    while IFS= read -r _n; do
        [ -z "$_n" ] && continue
        _i=$((_i + 1))
        _mark=""
        if [ -d "$MODULES_DIR/$_n" ]; then
            _mark="  [已安装]"
            if [ -f "$MODULES_DIR/$_n/disable" ]; then
                _mark="  [已安装·禁用中]"
            fi
        fi
        printf '  %2d) %s%s\n' "$_i" "$_n" "$_mark"
        _names="$_names $_n"
    done <<EOF
$_list
EOF
 
    printf '\n输入编号，可空格分隔多个（如 1 3），直接回车取消：'
    read -r _picks
    if [ -z "$_picks" ]; then
        printf '已取消\n'
        return 0
    fi
 
    _ok=0
    for _p in $_picks; do
        case "$_p" in
            ''|*[!0-9]*)
                printf '跳过无效编号：%s\n' "$_p"
                continue ;;
        esac
        _name=$(printf '%s\n' $_names | sed -n "${_p}p")
        if [ -z "$_name" ]; then
            printf '跳过超出范围的编号：%s\n' "$_p"
            continue
        fi
        printf '还原 %s ...\n' "$_name"
        rm -rf "$MODULES_DIR/$_name"
        if tar -xzf "$_a" -C "$MOD_ROOT" "modules/$_name"; then
            chown -R 0:0 "$MODULES_DIR/$_name" 2>/dev/null
            _ok=$((_ok + 1))
            printf '  完成\n'
        else
            printf '  解压失败（原因见上方）\n'
        fi
    done
 
    printf '\n已还原 %d 个模块。\n' "$_ok"
    if [ "$_ok" -gt 0 ]; then
        printf '重启后生效：reboot\n'
    fi
    return 0
}
 
# ------------------------------------------------------------
# 4. 查看备份
# ------------------------------------------------------------
do_list_backups() {
    _n=$(list_backups | wc -l | tr -d ' ')
    if [ "$_n" -eq 0 ]; then
        printf '\n没有备份文件（%s/modules_backup*.tar.gz）\n' "$SCRIPT_DIR"
        return 0
    fi
    printf '\n备份文件（按时间从新到旧）：\n'
    list_backups | while IFS= read -r _f; do
        printf '  %s  %s\n' "$(size_of "$_f")" "$(basename "$_f")"
    done
}
 
# ------------------------------------------------------------
# 主循环
# ------------------------------------------------------------
check_root
 
while :; do
    clear 2>/dev/null
    _mods=$(ls -1 "$MODULES_DIR"/*/module.prop 2>/dev/null | wc -l | tr -d ' ')
    _bks=$(list_backups | wc -l | tr -d ' ')
    printf '================================\n'
    printf '      Magisk 模块备份 / 还原\n'
    printf '================================\n'
    printf ' 脚本目录：%s\n' "$SCRIPT_DIR"
    printf ' 当前模块：%s 个\n' "$_mods"
    printf ' 已有备份：%s 个\n' "$_bks"
    printf '================================\n'
    printf ' 1. 备份所有模块（带日期时间）\n'
    printf ' 2. 全量还原（从备份整体替换）\n'
    printf ' 3. 选择性还原（可多选）\n'
    printf ' 4. 查看已有备份\n'
    printf ' 0. 退出\n'
    printf '================================\n'
    printf '请选择：'
    read -r _c
    case "$_c" in
        1) do_backup; pause ;;
        2) do_restore_all; pause ;;
        3) do_restore_pick; pause ;;
        4) do_list_backups; pause ;;
        0|q|Q) exit 0 ;;
        *) printf '无效输入：%s\n' "$_c"; sleep 1 ;;
    esac
done