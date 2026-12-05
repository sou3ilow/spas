export const labels={name:'氏名［日本語］',company:'会社［日本語］',department:'部署［日本語］',title:'役職［日本語］',email:'メール',phone:'電話',address:'住所［日本語］',url:'URL',notes:'補足',name_en:'氏名［英語］',company_en:'会社［英語］',department_en:'部署［英語］',title_en:'役職［英語］',address_en:'住所［英語］',extension:'内線',fax:'FAX'};

export function normalizeTags(values){
  if(!Array.isArray(values)||values.some(tag=>typeof tag!=='string'))throw Error('タグの形式が不正です');
  return [...new Set(values.flatMap(tag=>tag.split(/[,、，]/)).map(tag=>tag.trim()).filter(Boolean))];
}
