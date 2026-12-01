#!/usr/bin/env python3
"""Portable snapshot exporter: Python 3.9+ standard library, no network or credentials.

Input is the accepted 三类数据合并.json produced by export_fixed_scope.mjs.
Writes OOXML explicitly so IDs and chat strings never become formulas/numbers.
"""
import argparse
from datetime import datetime, timedelta, timezone
import hashlib
import json
import math
from pathlib import Path
import re
import tempfile
import unicodedata
import zipfile
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape

NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
BEIJING = timezone(timedelta(hours=8))
BAD_XML = re.compile('[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]')
ROLES = {'CurrentServer': '客服', 'Shop': '店铺／机器人', 'User': '买家',
         'Customer': '买家', 'Buyer': '买家', 'user': '买家'}


def clean(value):
    if value is None:
        return ''
    return BAD_XML.sub(lambda m: '\\u%04x' % ord(m[0]), str(value))


def text_parts(value):
    # 15,000 codepoints are at most 30,000 UTF-16 code units.
    value = clean(value)
    return [value[i:i+15000] for i in range(0, len(value), 15000)] or ['']


def number(value):
    if value is None or isinstance(value, bool) or str(value).strip() in ['', '-', '－', '—']:
        return None
    n = float(value)
    if not math.isfinite(n):
        raise ValueError('金额或次数不是有限数值')
    return n


def yuan(value):
    n = number(value)
    return None if n is None else n / 100


def date_serial(value):
    n = number(value)
    return None if n is None or n <= 0 else n / (86400000 if n > 1e11 else 86400) + 25569 + 8/24


def joined(value):
    return '；'.join(str(x) for x in value) if isinstance(value, list) else value


def col(n):
    result = ''
    while n:
        n, r = divmod(n-1, 26)
        result = chr(65+r) + result
    return result


def validate(data):
    a = data.get('acceptance', {})
    records = data.get('records')
    if a.get('complete_for_saved_scope') is not True or not isinstance(records, list):
        raise ValueError('只接受通过完整验收的合并 JSON，请先运行 audit 和 export_fixed_scope')
    if len(records) != a.get('expected') or len(records) != a.get('complete'):
        raise ValueError('记录数与验收结果不一致')
    cutoff = data['scope']['chatEndTime']
    if not isinstance(cutoff, int) or cutoff <= 0:
        raise ValueError('无效聊天截止时间')
    seen, order_buyers = set(), {}
    for r in records:
        for key in ['order_id', 'after_sale_id']:
            if not isinstance(r.get(key), str) or not re.fullmatch(r'\d+', r[key]):
                raise ValueError('订单与售后编号必须是完整数字字符串')
        if r['after_sale_id'] in seen:
            raise ValueError('售后编号重复')
        seen.add(r['after_sale_id'])
        if not r.get('buyer_key') or not r.get('profile', {}).get('nickname') or r.get('warnings'):
            raise ValueError('买家资料、关联键缺失或仍有警告')
        previous = order_buyers.setdefault(r['order_id'], r['buyer_key'])
        if previous != r['buyer_key']:
            raise ValueError('同一订单关联不同买家')
        pages = r.get('chat_pages', [])
        if not pages or any(p.get('has_more') is not (i < len(pages)-1) for i, p in enumerate(pages)):
            raise ValueError('聊天分页未完整结束')
        if any(not 0 < float(m['time']) <= cutoff for m in r['messages']):
            raise ValueError('聊天时间无效或越过截止时间')
    return records


def make_sheets(data):
    records = validate(data)
    sales, buyers, chats, goods = [], [], [], []
    links, unique_messages = {}, set()
    linked_count = 0
    for r in records:
        b = links.setdefault(r['buyer_key'], 'B%04d' % (len(links)+1))
        ids = [r['order_id'], r['after_sale_id'], b]
        a, p = r['aftersale'], r['profile']
        sales.append(ids + [r.get('source_page'), a.get('buyer_masked_nickname'),
            a.get('after_sale_type_text'), a.get('after_sale_status_text'), a.get('reason_text'),
            date_serial(a.get('apply_time')), yuan(a.get('refund_amount')), yuan(a.get('refund_post_amount')),
            a.get('quantity'), a.get('arbitrate_status_text'), a.get('logistics_shipped_text'),
            a.get('return_logistics_shipped_text'), a.get('after_sale_refund_type_text'), joined(a.get('tags')),
            date_serial(a.get('status_deadline')),
            '；'.join(str(x['content']['content']) for x in (a.get('deadline_text') or {}).get('item_list', [])
                     if isinstance(x.get('content'), dict) and x['content'].get('content')),
            len(a['goods']), len(r['messages']),
            '查询结果为空' if r.get('raw_message_count') == 0 else ('仅含已排除消息' if not r['messages'] else '已获取')])
        rate = p.get('return_rate')
        rate = float(rate[:-1])/100 if isinstance(rate, str) and rate.endswith('%') else rate
        revisit = p.get('revisit_72h')
        revisit = int(revisit[:-1]) if isinstance(revisit, str) and re.fullmatch(r'\d+次', revisit) else revisit
        buyers.append(ids + [p.get(k) for k in ['nickname','membership','membership_level','customer_group','source',
            'store_spend_yuan','store_purchase_count','average_order_value_yuan']] + [revisit, rate] +
            [p.get(k) for k in ['lucky_bag_count','note','member_spend_yuan','member_purchase_count',
             'member_average_yuan','return_count_estimated','return_count_status']])
        for i, g in enumerate(a['goods'], 1):
            spec = g.get('spec')
            if isinstance(spec, list):
                spec = '；'.join(str(x.get('value', '')) for x in spec)
            goods.append(ids + [i, g.get('name'), spec, g.get('merchant_code'),
                               yuan(g.get('pay_amount')), g.get('quantity'), joined(g.get('tags'))])
        for m in r['messages']:
            linked_count += 1
            unique_messages.add((r['buyer_key'], m['id']))
            content, card = text_parts(m.get('content')), text_parts(m.get('card_text'))
            n = max(len(content), len(card))
            for i in range(n):
                chats.append(ids + [str(m['id']), date_serial(m['time']), ROLES.get(m.get('role'), m.get('role')),
                    m.get('type'), content[i] if i < len(content) else '', card[i] if i < len(card) else '',
                    '%d/%d' % (i+1,n) if n > 1 else ''])
    cutoff = datetime.fromtimestamp(data['scope']['chatEndTime']/1000, BEIJING).isoformat(sep=' ', timespec='milliseconds')
    notes = '来源：已验收的合并 JSON（文件信息见 Excel 同名验收文件）；金额单位为元，时间为北京时间。'
    sheets = [
        dict(name='售后信息', rows=sales, headers=['订单号','售后单号','买家关联号','来源页码','列表脱敏昵称','售后类型','售后状态','申请原因','申请时间','退款金额（元）','退运费（元）','申请件数','仲裁状态','订单物流','退货物流','退款方式','售后标签','售后截止时间','期限提示','商品行数','关联消息条数','聊天查询结果'],
             notes=['%d 条售后；%d 个订单；%d 位买家。商品另见商品明细，一条售后金额只计一次。' % (len(records), len({r['order_id'] for r in records}), len(links)), notes], money=[9,10], dates=[8,17]),
        dict(name='买家资料', rows=buyers, headers=['订单号','售后单号','买家关联号','昵称','会员身份','会员等级','新客标签','来源','店铺消费金额（元）','店铺消费次数','店铺客单价（元）','72小时回访','退货率','中奖福袋数量','备注','会员消费金额（元）','会员消费次数','会员客单价（元）','退货次数（推算）','退货次数说明'],
             notes=['每行对应一条售后；同一买家可能重复关联。退货次数是推算，空值及“－”不等于零。', notes], money=[8,10,15,17], percent=[12]),
        dict(name='聊天明细', rows=chats, headers=['关联订单号','关联售后单号','买家关联号','消息ID','时间（北京时间）','发送方','消息类型','正文','卡片文字','文字分段'],
             notes=['%d 条关联消息；买家＋消息 ID 去重后 %d 条。正文与卡片文字均需查看；同一买家可能重复关联多个售后。' % (linked_count, len(unique_messages)),
                    '截止：'+cutoff+'。买家跨订单留存历史；不含媒体、OCR、语音转写及已排除的系统提示。超长文字分行且不截断。'], dates=[4]),
        dict(name='商品明细', rows=goods, headers=['订单号','售后单号','买家关联号','商品序号','商品名称','规格','商家编码','应付金额（元）','购买件数','保障标签'],
             notes=['每行一个商品；通过售后单号关联售后信息，避免多商品重复累计退款金额。', notes], money=[7])]
    return sheets, dict(aftersales=len(records), buyers=len(links), linked_messages=linked_count,
                        unique_buyer_message_pairs=len(unique_messages), chat_rows=len(chats), goods_rows=len(goods))


STYLES = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts>
<fonts count="3"><font><sz val="11"/><name val="Arial"/><color rgb="FF172B4D"/></font><font><b/><sz val="11"/><name val="Arial"/><color rgb="FF17365D"/></font><font><b/><sz val="16"/><name val="Arial"/><color rgb="FFFFFFFF"/></font></fonts>
<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDCE6F1"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF17365D"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="7">
<xf numFmtId="0" fontId="0" fillId="2" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="49" fontId="0" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="4" fontId="0" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="164" fontId="0" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="10" fontId="0" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="1" fillId="3" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="2" fillId="4" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center"/></xf>
</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>'''


def cell(address, value, style=0):
    if value is None:
        return '<c r="%s" s="%d"/>' % (address, style)
    if isinstance(value, (int,float)) and not isinstance(value, bool):
        if not math.isfinite(value):
            raise ValueError('非有限数字')
        return '<c r="%s" s="%d" t="n"><v>%s</v></c>' % (address, style, value)
    text = clean(value)
    if len(text.encode('utf-16-le'))//2 > 32767:
        raise ValueError('单元格超过 Excel 字数上限：'+address)
    return '<c r="%s" s="%d" t="inlineStr"><is><t xml:space="preserve">%s</t></is></c>' % (address, style, escape(text).replace('\r','&#13;'))


def worksheet(s):
    end=len(s['rows'])+5
    if end>1048576:
        raise ValueError('Excel 行数超限；请缩小采集范围或分批导出')
    widths=[]
    for i,h in enumerate(s['headers']):
        widths.append(27 if '单号' in h or h in ['订单号','消息ID'] else 65 if h in ['正文','卡片文字','商品名称'] else 40 if h in ['期限提示','退货次数说明','备注','规格'] else 24 if '时间' in h else 18)
    last=col(len(widths))
    xml=['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>', '<worksheet xmlns="'+NS+'">',
         '<dimension ref="A1:%s%d"/>' % (last,end),
         '<sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane xSplit="3" ySplit="5" topLeftCell="D6" activePane="bottomRight" state="frozen"/><selection pane="bottomRight" activeCell="D6" sqref="D6"/></sheetView></sheetViews>',
         '<sheetFormatPr defaultRowHeight="18"/><cols>']
    xml.extend('<col min="%d" max="%d" width="%d" customWidth="1"/>' % (i,i,w) for i,w in enumerate(widths,1))
    xml.append('</cols><sheetData>')
    for row, value, style, height in [(1,s['name'],6,30),(2,s['notes'][0],0,30),(3,s['notes'][1],0,36)]:
        xml.append('<row r="%d" ht="%d" customHeight="1">%s</row>' % (row,height,cell('A'+str(row),value,style)))
    xml.append('<row r="5" ht="32" customHeight="1">'+''.join(cell(col(i+1)+'5',h,5) for i,h in enumerate(s['headers']))+'</row>')
    for r, values in enumerate(s['rows'],6):
        cells=[]; lines=1
        for i, value in enumerate(values):
            style=3 if i in s.get('dates',[]) else 2 if i in s.get('money',[]) else 4 if i in s.get('percent',[]) else 1 if isinstance(value,str) else 0
            cells.append(cell(col(i+1)+str(r),value,style))
            if isinstance(value,str):
                count=sum(max(1,math.ceil(sum(2 if unicodedata.east_asian_width(c) in 'WF' else 1 for c in part)/max(1,widths[i]-2))) for part in value.split('\n'))
                lines=max(lines,count)
        xml.append('<row r="%d" ht="%d" customHeight="1">%s</row>' % (r,min(409,max(26,lines*16+8)),''.join(cells)))
    xml.append('</sheetData><autoFilter ref="A5:%s%d"/>' % (last,end))
    xml.append('<mergeCells count="3">'+''.join('<mergeCell ref="A%d:%s%d"/>' % (r,last,r) for r in [1,2,3])+'</mergeCells></worksheet>')
    return ''.join(xml)


def verify_xlsx(path, sheets):
    ns={'s':NS}
    with zipfile.ZipFile(path) as z:
        if z.testzip():
            raise ValueError('ZIP 校验失败')
        for i,s in enumerate(sheets,1):
            root=ET.fromstring(z.read('xl/worksheets/sheet%d.xml' % i))
            rows=[r for r in root.findall('s:sheetData/s:row',ns) if int(r.get('r'))>=6]
            if len(rows)!=len(s['rows']) or root.findall('.//s:f',ns):
                raise ValueError('导出行数或公式校验失败')
            for row, values in zip(rows,s['rows']):
                for c,value in zip(row,values):
                    if isinstance(value,(int,float)) and not isinstance(value,bool):
                        if float(c.find('s:v',ns).text)!=float(value):raise ValueError('数值校验失败')
                    elif value is not None:
                        actual=''.join(c.find('s:is',ns).itertext())
                        if c.get('t')!='inlineStr' or actual!=clean(value):raise ValueError('文字或编号校验失败：'+s['name']+'!'+c.get('r'))


def export(source, target):
    source, target = Path(source), Path(target)
    data=json.loads(source.read_text(encoding='utf-8'))
    sheets, counts=make_sheets(data)
    target.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent,suffix='.xlsx.tmp',delete=False) as tmp:
        temp=Path(tmp.name)
    try:
        with zipfile.ZipFile(temp,'w',compression=zipfile.ZIP_DEFLATED) as z:
            z.writestr('[Content_Types].xml','<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'+''.join('<Override PartName="/xl/worksheets/sheet%d.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' % i for i in range(1,len(sheets)+1))+'</Types>')
            z.writestr('_rels/.rels','<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
            z.writestr('xl/workbook.xml','<?xml version="1.0"?><workbook xmlns="'+NS+'" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>'+''.join('<sheet name="%s" sheetId="%d" r:id="rId%d"/>' % (s['name'],i,i) for i,s in enumerate(sheets,1))+'</sheets></workbook>')
            z.writestr('xl/_rels/workbook.xml.rels','<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+''.join('<Relationship Id="rId%d" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet%d.xml"/>' % (i,i) for i in range(1,len(sheets)+1))+'<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')
            z.writestr('xl/styles.xml',STYLES)
            for i,s in enumerate(sheets,1):z.writestr('xl/worksheets/sheet%d.xml' % i,worksheet(s))
        verify_xlsx(temp,sheets)
        temp.replace(target)
    finally:
        temp.unlink(missing_ok=True)
    proof={'file':str(target.resolve()),'source_file':str(source.resolve()),'source_sha256':hashlib.sha256(source.read_bytes()).hexdigest(),
           'counts':counts,'sheets':[{ 'name':s['name'],'rows':len(s['rows'])} for s in sheets],
           'exact_cell_values_verified':True,'alternating_row_colors':False}
    target.with_suffix('.验收.json').write_text(json.dumps(proof,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    return proof


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source',help='已验收的三类数据合并.json')
    parser.add_argument('target',help='输出 .xlsx 路径')
    args=parser.parse_args()
    if Path(args.target).suffix.lower()!='.xlsx':parser.error('输出文件必须为 .xlsx')
    print(json.dumps(export(args.source,args.target),ensure_ascii=False,indent=2))
