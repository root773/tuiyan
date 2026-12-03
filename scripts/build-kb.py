# -*- coding: utf-8 -*-
"""
把 需求及情绪及特质.xlsx 编译成程序用的 JSON。
用法：  python scripts/build-kb.py   （或双击 重建知识库.bat）

改完 Excel 后跑一次，刷新页面即生效，不用重启服务。
"""
import json
import os
import re
import sys

try:
    import openpyxl
except ImportError:
    print('缺少 openpyxl，请先执行： pip install openpyxl')
    sys.exit(1)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
XLSX = os.path.join(ROOT, '需求及情绪及特质.xlsx')

if not os.path.exists(XLSX):
    print('没找到 需求及情绪及特质.xlsx，请把它放在项目根目录：', ROOT)
    sys.exit(1)


def clean(v):
    if v is None:
        return ''
    return re.sub(r'\s+', ' ', str(v)).strip()


def rows_of(wb, name):
    if name not in wb.sheetnames:
        print('缺少工作表：', name)
        return []
    ws = wb[name]
    data = list(ws.iter_rows(values_only=True))
    if not data:
        return []
    header = [clean(h) for h in data[0]]
    out = []
    for r in data[1:]:
        if not any(c not in (None, '') for c in r):
            continue
        out.append({header[i]: r[i] for i in range(len(header)) if i < len(r) and header[i]})
    return out


wb = openpyxl.load_workbook(XLSX, read_only=True, data_only=True)

needs = [
    {
        'id': i + 1,
        'name': clean(r.get('需求')),
        'desc': clean(r.get('核心描述')),
        'history': clean(r.get('从古至今的满足方式')),
    }
    for i, r in enumerate(rows_of(wb, '需求'))
]
needs = [x for x in needs if x['name']]

emotions = [
    {
        'id': i + 1,
        'name': clean(r.get('情绪名称')),
        'desc': clean(r.get('核心描述')),
        'trigger': clean(r.get('产生方式')),
        'history': clean(r.get('从古至今的营造方式')),
        'note': clean(r.get('（情绪的产生的特点及说明）')),
    }
    for i, r in enumerate(rows_of(wb, '情绪'))
]
emotions = [x for x in emotions if x['name']]

traits = [
    {
        'id': i + 1,
        'name': clean(r.get('特质名称')),
        'logic': clean(r.get('替代逻辑')),
        'pain': clean(r.get('旧方式的致命痛点')),
        'evolution': clean(r.get('产品/服务变化过程')),
        'emotion': clean(r.get('用户感知到的情绪')),
        'fit': clean(r.get('适用场景')),
        'unfit': clean(r.get('不适用场景')),
        'combo': clean(r.get('可组合的特质')),
        'cost': clean(r.get('潜在代价')),
        'driver': clean(r.get('主要驱动源')),
        'next': clean(r.get('延展方向')),
    }
    for i, r in enumerate(rows_of(wb, '特质'))
]
traits = [x for x in traits if x['name']]

kb = {
    'version': 1,
    'source': '需求及情绪及特质.xlsx',
    'stats': {'needs': len(needs), 'emotions': len(emotions), 'traits': len(traits)},
    'needs': needs,
    'emotions': emotions,
    'traits': traits,
}

out_dir = os.path.join(ROOT, 'lib', 'data')
os.makedirs(out_dir, exist_ok=True)

with open(os.path.join(out_dir, 'kb.json'), 'w', encoding='utf-8') as f:
    json.dump(kb, f, ensure_ascii=False, indent=1)

with open(os.path.join(out_dir, 'kb-data.js'), 'w', encoding='utf-8') as f:
    f.write('// 由 需求及情绪及特质.xlsx 编译生成，请勿手改\n')
    f.write('export default ')
    json.dump(kb, f, ensure_ascii=False, separators=(',', ':'))
    f.write(';\n')

print('编译完成：%d 个需求 / %d 种情绪 / %d 个特质' % (len(needs), len(emotions), len(traits)))
print('输出：lib/data/kb.json, lib/data/kb-data.js')
