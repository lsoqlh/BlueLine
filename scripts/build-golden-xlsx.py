#!/usr/bin/env python3
"""金样标注清单 → xlsx（带下拉验证，方便人工在表格内标注）。

从 backups/golden-set-*.json 读取（build-golden-set.mjs 生成的），
生成 xlsx：每行一条事件-实体链接，列含事件标题/摘要/实体/origin/predVerdict/信源，
最后两列「实体链接」「信源URL」带下拉（✓/✗/△）+ 备注列。

用法：python3 scripts/build-golden-xlsx.py [golden-set-xxx.json]
输出：backups/golden-set-xxx.xlsx
"""
import json, sys, glob, os
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.utils import get_column_letter

# 找最新 golden-set json
backup_dir = os.path.join(os.path.dirname(__file__), '..', 'backups')
if len(sys.argv) > 1:
    json_path = sys.argv[1]
else:
    files = sorted(glob.glob(os.path.join(backup_dir, 'golden-set-*.json')))
    if not files:
        print('找不到 golden-set json，先跑 node scripts/build-golden-set.mjs')
        sys.exit(1)
    json_path = files[-1]

data = json.load(open(json_path))
items = data['items']

wb = Workbook()
ws = wb.active
ws.title = '金样标注'

# 表头：信源名 / 信源URL 分两列；URL 做超链接
headers = ['#', '日期', '实体', 'origin', 'predVerdict', '事件标题', '事件摘要', '信源名', '信源URL(点击打开)', '实体链接', '信源URL对错', '备注']
header_font = Font(bold=True, color='FFFFFF')
header_fill = PatternFill(start_color='2E4A6E', end_color='2E4A6E', fill_type='solid')
for col, h in enumerate(headers, 1):
    c = ws.cell(row=1, column=col, value=h)
    c.font = header_font
    c.fill = header_fill
    c.alignment = Alignment(vertical='center', wrap_text=True)

# 数据行：信源名和 URL 分开，URL 做超链接
link_font = Font(color='0563C1', underline='single')
for i, item in enumerate(items):
    row = i + 2
    srcs = item.get('sources', [])[:3]
    names = '; '.join(s['name'] for s in srcs) or '无信源'
    ws.cell(row=row, column=1, value=i + 1)
    ws.cell(row=row, column=2, value=item['date'])
    ws.cell(row=row, column=3, value=item['entityRef'])
    ws.cell(row=row, column=4, value=item['origin'])
    ws.cell(row=row, column=5, value=item['predVerdict'])
    ws.cell(row=row, column=6, value=item['title'])
    ws.cell(row=row, column=7, value=item['summary'])
    ws.cell(row=row, column=8, value=names)
    # 信源 URL 列：第一个有 URL 的做超链接，多个则换行列出
    urls = [s.get('url') for s in srcs if s.get('url')]
    url_cell = ws.cell(row=row, column=9)
    if urls:
        # 多个 URL 换行，各自超链接
        first = urls[0]
        url_cell.value = first
        url_cell.hyperlink = first
        url_cell.font = link_font
        if len(urls) > 1:
            url_cell.value = '\n'.join(urls)
            # openpyxl 一个 cell 只能一个 hyperlink，多 URL 时用批注提示可点击第一/手动复制
            url_cell.hyperlink = first
            url_cell.font = link_font
            url_cell.alignment = Alignment(wrap_text=True, vertical='top')
    else:
        url_cell.value = '无URL'
    # 10/11 列留空，等用户填下拉

# 列宽
widths = [5, 11, 14, 16, 12, 45, 40, 16, 40, 10, 10, 20]
for col, w in enumerate(widths, 1):
    ws.column_dimensions[get_column_letter(col)].width = w

# 下拉验证（✓/✗/△）应用到「实体链接」「信源URL对错」两列（现在在第 10、11 列）
dv = DataValidation(type='list', formula1='"✓,✗,△"', allow_blank=True, showDropDown=False)
dv.error = '请选 ✓ / ✗ / △'
dv.errorTitle = '无效值'
ws.add_data_validation(dv)
for col in [10, 11]:
    dv.add(ws.cell(row=2, column=col))
    dv.add(f'{get_column_letter(col)}2:{get_column_letter(col)}{len(items)+1}')

# 冻结首行 + 首列
ws.freeze_panes = 'C2'

# 自动筛选
ws.auto_filter.ref = f'A1:L{len(items)+1}'

# 说明 sheet
ws2 = wb.create_sheet('说明')
notes = [
    '金样标注说明',
    '',
    '判断标准：',
    '实体链接 ✓ = 事件标题/摘要确实点名了这个公司/商品（ticker 代码或其名称/别名）',
    '实体链接 ✗ = 不该链（如商品页混入 IBM/Intel、媒体名误当公司、泛概念）',
    '实体链接 △ = 存疑（拿不准，备注说明）',
    '信源URL ✓ = URL 点开是信源名的文章',
    '信源URL ✗ = URL 对不上信源名（张冠李戴/指向首页）',
    '信源URL △ = 存疑',
    '',
    'predVerdict 是 linkVerdict 的预判定，供参考：',
    '  evidence = 应该链接（标题命中）',
    '  unverified = 无法验证（实体名缺失，暂信 LLM）',
    '  reject = 不该链接（有名字但文本没命中）',
    '',
    '目标：实体误挂率 <5%（200 条里 ✗ ≤10）。',
    '填完后告诉我，我写脚本统计误挂率/错链率，决定是否修 linkVerdict。',
]
for i, line in enumerate(notes, 1):
    ws2.cell(row=i, column=1, value=line)
ws2.column_dimensions['A'].width = 90

xlsx_path = json_path.replace('.json', '.xlsx')
wb.save(xlsx_path)
print(f'xlsx 已生成：{xlsx_path}（{len(items)} 条）')
